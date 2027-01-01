/** What hides behind a program's name, and what an answer for one never covers. */
import { expect, test } from "bun:test";

import { limitedKinds, whyNoLimited } from "./limited.ts";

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
  // The recorded requests' own kinds of line
  expect(
    shell(
      "nice termctrl video a.termctrl --font-family 'A Mono' -o a.mp4; ionice -c 3 termctrl markers a.termctrl",
    ),
  ).toEqual(["shell termctrl"]);
});

test("the everyday commands a saved answer names are part of one, with no repository", () => {
  expect(shell("git add a && git commit -m x && git status -sb")).toEqual([
    "shell git add",
    "shell git commit",
    "shell git status",
  ]);
  expect(shell("cd sub && mise run check")).toEqual([
    "shell cd",
    "shell mise run check",
  ]);

  // The folder the line runs in, when that's outside the session's own
  const elsewhere = (command: string, workdir: string) =>
    limitedKinds({
      action: "shell",
      command,
      resources: [],
      directory: "/tmp/work",
      workdir,
    });

  expect(elsewhere("git fetch -q", "/home/someone/files")).toEqual([
    "shell git fetch",
  ]);
  expect(elsewhere("git fetch -q", "/home/someone")).toBeUndefined();
  expect(
    elsewhere("cd .. && git add -A", "/home/someone/files"),
  ).toBeUndefined();

  for (const command of [
    "git add -f a",
    "git push --force origin main",
    "git checkout -- a",
    "git worktree remove wt",
    "git -C /tmp/other status",
    "cd /home/someone/other && git add -A",
    "git status && rm a",
  ])
    expect(shell(command)).toBeUndefined();
});

test("a program that has reading commands is covered for those and nothing that types or runs", () => {
  expect(
    shell(
      "termctrl show --recording a.termctrl --at-marker one; termctrl list --all",
    ),
  ).toEqual(["shell termctrl"]);

  for (const command of [
    "termctrl start demo -- sh",
    "termctrl send demo text:rm",
    "termctrl show -- rm a",
    "termctrl show demo --send enter",
    "termctrl show demo -senter",
    "termctrl show --pipe -- rm a",
    "termctrl stop demo",
  ])
    expect(shell(command)).toBeUndefined();
});

test("asking about a program is its own kind, and only when it asks nothing else", () => {
  expect(
    shell("rm --help; sh --version; termctrl start --help; which rm sh"),
  ).toEqual(["help rm", "help sh", "help termctrl", "help which"]);
  expect(shell("command -v rm")).toEqual(["help command -v"]);

  for (const command of [
    "rm a --help",
    "sh script --help",
    "ssh host rm --help",
    "env rm --help",
    "./tool --help",
    "tool.sh --help",
    "omarchy-restart-waybar --help",
    "termctrl start demo --help",
    "command rm a",
  ])
    expect(shell(command)).toBeUndefined();
});

test("what only runs a command is judged by the command", () => {
  expect(shell("ionice -c3 nice -n 5 timeout 9 ffmpeg -i a b")).toEqual([
    "shell ffmpeg",
  ]);

  for (const command of [
    "ionice -c 3 rm a",
    "ionice -p 123",
    "time sh x",
    "timeout 9 termctrl start demo",
  ])
    expect(shell(command)).toBeUndefined();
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
    "git show HEAD",
    "gh pr list",
    "mise exec -- rm a",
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

const tool = (
  action: string,
  input: Readonly<Record<string, string | boolean>> = {},
) =>
  limitedKinds({
    action,
    resources: [action.replace(/\.(?:write|bot) /, "_")],
    input,
    directory: "/tmp/work",
  });

test("only a tool placed by what it does is covered, and a new one starts out refused", () => {
  expect(tool("gh.write repo_create a private")).toEqual([
    "tool gh.write repo_create",
  ]);
  expect(tool("gh.write repo_fork a/b")).toEqual(["tool gh.write repo_fork"]);
  expect(tool("gh.write run_cancel a/b")).toEqual(["tool gh.write run_cancel"]);
  expect(tool("git.write fetch", { prune: true, force: false })).toEqual([
    "tool git.write fetch",
  ]);

  for (const action of [
    // Merges, publishes and releases
    "gh.write pr_merge 5",
    "gh.write release_create v1",
    "git.write merge main",
    "git.write pull",
    // Secrets, access, visibility, archiving, editing and deleting
    "gh.write secret_set A",
    "gh.write repo_edit a/b",
    "gh.write repo_archive a/b",
    "gh.write repo_delete a",
    // Restarts and stops
    "system-bridge.write power restart",
    "opencode2.write service_restart",
    "systemd.write unit_start a.service",
    "pitchfork.write stop dev",
    // Clicks, types and runs
    "browse.write click",
    "omarchy.write plugin_remove x",
    "npm.write install x",
    "mise.write run check",
    "gh.write api POST repos/a/b",
    // What removes, posts words, or that Upkeep has never heard of
    "git.write worktree_remove /tmp/x",
    "gh.write pr_comment 5",
    "gh.write repo_polish a/b",
    "gh.bot repo_fork a/b",
    "home-assistant_search__search",
    "edit",
  ])
    expect(tool(action)).toBeUndefined();
});

test("a covered tool isn't covered for a call that goes further", () => {
  expect(tool("dot.write git_commit a", { message: "x" })).toEqual([
    "tool dot.write git_commit",
  ]);

  for (const [action, input] of [
    ["gh.write repo_create a public", {}],
    ["gh.write repo_create a private", { visibility: "public" }],
    ["gh.write repo_create a", {}],
    ["dot.write git_commit a", { push: true }],
    ["dot.write git_commit a", { amend: true }],
    ["gh.write pr_checkout 5", { force: true }],
    ["git.write switch a", { discardChanges: true }],
  ] as const)
    expect(tool(action, input)).toBeUndefined();
});

test("bun and mise run what a folder holds, so only the agent's own or a tracked one", () => {
  const elsewhere = (command: string, tracked: boolean) =>
    limitedKinds({
      action: "shell",
      command,
      resources: [],
      directory: "/tmp/work",
      workdir: "/home/someone/files",
      tracked,
    });

  expect(shell("mise run check; bun install")).toEqual([
    "shell mise run check",
    "shell bun install",
  ]);

  for (const command of [
    "mise run check",
    "bun run build",
    "bun install",
    "bun test",
  ]) {
    expect(elsewhere(command, false)).toBeUndefined();
    expect(elsewhere(command, true)).toHaveLength(1);
  }

  expect(elsewhere("git add -A", false)).toEqual(["shell git add"]);
});

test("a push is covered only from the user's own folder, or a tracked repository", () => {
  const push = (
    command: string,
    more: { readonly tracked?: boolean; readonly originOwn?: boolean },
    workdir = "/tmp/work",
  ) => {
    const request = {
      action: "shell",
      command,
      resources: [],
      directory: "/tmp/work",
      workdir,
      repository: "someone/app",
      pushRepository: "someone/app",
      ...more,
    };

    return limitedKinds(request) ?? whyNoLimited(request);
  };

  expect(push("git push origin main", { originOwn: true })).toEqual([
    "shell git push",
  ]);
  expect(push("dot git commit -m x --push", { tracked: true })).toEqual([
    "shell dot git commit --push",
  ]);

  for (const refused of [
    push("git push origin main", {}),
    push("dot git commit -m x --push", {}),
    // The user's own, but not the agent's folder and not tracked
    push("git push origin main", { originOwn: true }, "/home/someone/app"),
  ])
    expect(refused).toStartWith("a push publishes");

  expect(push("dot git commit -m x", {})).toEqual(["shell dot git commit"]);
});

test("a program no list names is asked about only as the line's one command", () => {
  expect(shell("mytool --version")).toEqual(["help mytool"]);
  // Beside others it may just run, so there's no answer at all
  expect(shell("mytool --version; which rm")).toBeUndefined();
  expect(shell("rm --help; mytool --help")).toBeUndefined();
  expect(
    whyNoLimited({
      action: "shell",
      command: "mytool --version; which rm",
      resources: [],
      directory: "/tmp/work",
    }),
  ).toStartWith("Upkeep doesn't know `mytool`");
});

test("a card can say why there's no allow for", () => {
  const why = (command: string) =>
    whyNoLimited({
      action: "shell",
      command,
      resources: [],
      directory: "/tmp/work",
    });

  expect(why("python3 x.py && ffmpeg a")).toBe(
    "this line runs a script, which could do anything",
  );
  expect(why("for f in *; do sh $f; done")).toBe(
    "this line runs a script, which could do anything",
  );
  expect(why("ffmpeg a > out")).toStartWith(
    "this line has more than plain commands",
  );
  expect(why("git show HEAD")).toStartWith("`git show` as written here");
  expect(why("ffmpeg a | ssh host")).toStartWith("`ssh` can run");
  expect(why("find . -delete")).toStartWith("`find` is told to");
  expect(
    whyNoLimited({
      action: "shell",
      command: "mise run check",
      resources: [],
      directory: "/tmp/work",
      workdir: "/home/someone/files",
    }),
  ).toStartWith("`mise run` runs what that folder holds");
});

test("a card can say why a tool has none", () => {
  const why = (action: string, input: Readonly<Record<string, boolean>> = {}) =>
    whyNoLimited({ action, resources: [], input, directory: "/tmp/work" });

  expect(why("gh.write pr_merge 5")).toStartWith("it isn't on the short list");
  expect(why("gh.write repo_create a public")).toStartWith(
    "only creating a private repository",
  );
  expect(why("git.write fetch", { force: true })).toStartWith(
    "this call forces",
  );
});
