/** What hides behind a program's name, and what an answer for one never covers. */
import { expect, test } from "bun:test";

import { limitedKinds } from "./limited.ts";

const shell = (command: string) =>
  limitedKinds({
    action: "shell",
    command,
    resources: [command],
    directory: "/tmp/opencode/music-four/bs",
    workdir: "/tmp/opencode/music-four/bs",
  });

test("a line of plainly named programs is those programs, whatever they're given", () => {
  expect(
    shell("ffmpeg -i a.wav -af astats -f null - 2>&1 | grep -E 'RMS|Peak'"),
  ).toEqual(["shell ffmpeg", "shell grep"]);
  expect(shell("cd out && ffprobe a.wav; echo done")).toEqual([
    "shell cd",
    "shell ffprobe",
    "shell echo",
  ]);
  expect(shell("timeout -k 5 30s ffmpeg -i a.wav b.wav")).toEqual([
    "shell ffmpeg",
  ]);
  expect(shell("nice -n 10 nohup ffmpeg -i a.wav b.wav")).toEqual([
    "shell ffmpeg",
  ]);
  expect(shell("find . -name '*.wav' | sed -n '1,40p;$p'")).toEqual([
    "shell find",
    "shell sed",
  ]);
  expect(shell("cat a | sed -E 's/x+/y/g' | sort -u")).toEqual([
    "shell cat",
    "shell sed",
    "shell sort",
  ]);
});

test("anything that could run or remove more than its name says is covered by none", () => {
  const refused = [
    // What's never covered, alone or hidden in a longer line
    "ffmpeg -i a.wav b.wav | sh",
    "ffmpeg -i a.wav b.wav && rm -rf out",
    "ffmpeg -i a.wav b.wav\nrm a.wav",
    "ffmpeg -i a.wav b.wav; curl https://example.com",
    "bash -c 'ffmpeg -i a.wav b.wav'",
    "sudo ffmpeg -i a.wav b.wav",
    "env ffmpeg -i a.wav b.wav",
    "xargs ffmpeg",
    "watch ffprobe a.wav",
    "python3.12 x",
    "gcc-14 a.c",
    "omarchy-restart-waybar",
    "git status",
    "gh pr list",
    "mise run check",
    "docker ps",
    "awk '{print}' a",
    "ssh host ls",
    // A script by path, or by a name that says it is one
    "./ffmpeg -i a.wav",
    "/tmp/ffmpeg -i a.wav",
    "build.sh",
    // Substitutions, variables and redirects the shell acts on
    "ffmpeg -i $(cat name) b.wav",
    "ffmpeg -i `cat name` b.wav",
    'ffmpeg -i "$HOME/a.wav" b.wav',
    "ffmpeg -i a.wav b.wav > out.txt",
    "grep x <(cat a)",
    "ffmpeg -i a.wav b.wav &",
    // What changes the meaning of the rest of the line
    "PATH=. ffmpeg -i a.wav",
    "export PATH=. && ffmpeg -i a.wav",
    "alias ffmpeg=rm; ffmpeg a",
    "for f in a b; do ffmpeg -i a; done",
    "printf -v PATH . && ffmpeg -i a.wav",
    "test -v 'x[$(rm a)]'",
    // Wrappers that say more than which command
    "timeout 5 rm a",
    "timeout --foreground rm a",
    "nice -n 1 sh x",
    "time -o out ffmpeg -i a.wav",
    "nohup",
    // Arguments that run or delete
    "find . -exec rm '{}' ';'",
    "find . -name x -delete",
    "find . '-exe''c' rm ';'",
    "sed -n '1e rm a' f",
    "sed 's/a/b/e' f",
    "sed 's/a/b/w out' f",
    "sed -f script f",
    "sed '1p;e rm a' f",
    "sed --expr=e f",
    "rg --pre sh x",
    "sort --compress-prog=sh a",
  ];

  expect(refused.filter((command) => shell(command) !== undefined)).toEqual([]);
});

test("what the resources ask has to be in the line, and it has to be the user's to allow", () => {
  const asked = {
    action: "shell",
    command: "ffmpeg -i a.wav b.wav",
    resources: ["ffmpeg -i a.wav b.wav"],
    directory: "/tmp/work",
  };

  expect(limitedKinds(asked)).toEqual(["shell ffmpeg"]);
  expect(limitedKinds({ ...asked, resources: ["rm a.wav"] })).toBeUndefined();
  expect(limitedKinds({ ...asked, required: true })).toBeUndefined();
  expect(limitedKinds({ ...asked, save: [] })).toBeUndefined();
  expect(limitedKinds({ ...asked, action: "shell.listed" })).toBeUndefined();
});

test("a tool is that tool alone, and not one that acts on anything or removes", () => {
  const tool = (action: string) =>
    limitedKinds({
      action,
      resources: [action.replace(/\.(?:write|bot) /, "_")],
      input: {},
      directory: "/tmp/work",
    });

  expect(tool("git.write fetch")).toEqual(["tool git.write fetch"]);
  expect(tool("git.write worktree_remove /tmp/x")).toBeUndefined();
  expect(tool("ha-bridge.write call_action light.turn_on")).toBeUndefined();
  expect(tool("browse.write click")).toBeUndefined();
  expect(tool("mise.write run check")).toBeUndefined();
  expect(tool("edit")).toBeUndefined();
});
