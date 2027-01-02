/** What hides behind a program's name, and what an answer for one never covers. */
import { expect, test } from "bun:test";

import { limitedKinds, whyNoLimited } from "./limited.ts";

const shell = (
  command: string,
  more: {
    readonly directory?: string;
    readonly workdir?: string;
    readonly tracked?: boolean;
  } = {},
) =>
  limitedKinds({
    action: "shell",
    command,
    resources: [command],
    directory: "/tmp/opencode/music-four/bs",
    workdir: "/tmp/opencode/music-four/bs",
    ...more,
  });

const offered = (commands: ReadonlyArray<string>) =>
  commands.filter((command) => shell(command) === undefined);

const covered = (commands: ReadonlyArray<string>) =>
  commands.filter((command) => shell(command) !== undefined);

test("a line of programs on the list is those programs, whatever they read", () => {
  expect(
    shell("ffprobe -v error -show_entries stream=codec:format=duration a.wav"),
  ).toEqual(["shell ffprobe"]);
  expect(shell("cd out && cat a.log | grep -E 'RMS|Peak'; echo done")).toEqual([
    "shell cd",
    "shell cat",
    "shell grep",
    "shell echo",
  ]);
  expect(shell("timeout -k 5 30s wc -l a")).toEqual(["shell wc"]);
  expect(shell("find . -name '*.wav' -mtime -1 | sed -n '1,40p;$p'")).toEqual([
    "shell find",
    "shell sed",
  ]);
  // The recorded requests' own kinds of line
  expect(
    shell(
      "nice termctrl video a.termctrl --font-family 'A Mono' -o a.mp4; ionice -c 3 termctrl markers a.termctrl",
    ),
  ).toEqual(["shell termctrl"]);

  expect(
    offered([
      "head -50 a; tail -n 5 a; ls -la; stat -c %s a; file -b --mime-type a",
      "du -sh . | sort -rh -k 1 | uniq -c -f 1; df -h; cut -c1-9 a | tr a b",
      "diff -u a b; jq -r .a b.json; rg -n --hidden --glob '*.ts' x; uniq -f 1 in",
      "sed -ne 1p a; sed --quiet -E 's/a+/b/p' a; sort --numeric-sort a",
    ]),
  ).toEqual([]);
});

test("any other program is covered by none, whatever the review tried", () => {
  expect(
    covered([
      "sort -S 1k --co=sh /etc/passwd",
      "dc -e '!id'",
      "gnuplot -e 'system(\"id\")'",
      "rbash -c id",
      "gzip important.db",
      "my-deploy --help",
      "mailx a@b.com",
      "csplit a 2",
      "sponge a",
      "ffmpeg -n -i a.wav b.wav",
      "printf '%n' 'x[$(rm a)]'",
      "test -v 'x[$(rm a)]'",
      "ffmpeg -i a.wav b.wav | sh",
      "cat a && rm -rf out",
      "cat a\nrm a",
      "bash -c 'cat a'",
      "sudo cat a",
      "env cat a",
      "xargs cat",
      "watch cat a",
      "python3.12 x",
      "omarchy-restart-waybar",
      "gh pr list",
      "mise exec -- rm a",
      "ssh host ls",
      "git show HEAD",
      // A script by path, or a program by one
      "./cat a",
      "/usr/bin/cat a",
      "build.sh",
      // Substitutions, variables and redirects the shell acts on
      "cat $(cat name)",
      "cat `cat name`",
      'cat "$HOME/a"',
      "cat a > out.txt",
      "grep x <(cat a)",
      "cat a &",
      // What changes the meaning of the rest of the line
      "PATH=. cat a",
      "export PATH=. && cat a",
      "alias cat=rm; cat a",
      "for f in a b; do cat a; done",
      // Wrappers that say more than which command
      "timeout 5 rm a",
      "timeout --foreground rm a",
      "nice -n 1 sh x",
      "time -o out cat a",
      "nohup",
    ]),
  ).toEqual([]);
});

test("a listed program isn't covered for what writes, deletes or runs", () => {
  expect(
    covered([
      "sort --compress-prog=sh a",
      "sort --co sh a",
      "sort --out=a b",
      "sort -o a b",
      "sort -uo a b",
      "sort -ro/tmp/a b",
      "sort -T . a",
      "sort --files0-from=a",
      "uniq in out",
      "uniq -c in out",
      "uniq -f 1 in out",
      "uniq -- in out",
      "uniq - out",
      "file -C -m magic",
      "file --comp -m magic",
      "file -z a.gz",
      "file -bZ a.gz",
      "file --uncompress a.gz",
      "diff -l a b",
      "diff -ul a b",
      "diff --pag a b",
      "rg --pre sh x",
      "rg --hostname-bin=sh x",
      "rg -z x",
      "rg -iz x",
      "rg --search-zip x",
      "find . -exec rm '{}' ';'",
      "find . -name x -delete",
      "find . '-exe''c' rm ';'",
      "find . -fprint out",
      "find . -fls out",
      "sed 1p f",
      "sed -n -i p f",
      "sed -ni p f",
      "sed -n '1e rm a' f",
      "sed -n 's/a/b/e' f",
      "sed -n 's/a/b/w out' f",
      "sed -n -f script f",
      "sed -n '1p;e rm a' f",
      "sed -n --expr=e f",
      "ffprobe -o out a.wav",
      "ffprobe -report a.wav",
      "ffprobe -f lavfi 'amovie=a.wav,ametadata=print:file=out'",
      "ffprobe http://example.com/a",
      "ffprobe -i concat:a",
      "ffprobe -protocol_whitelist all a",
    ]),
  ).toEqual([]);

  expect(
    offered([
      "sort -S 1k /etc/passwd",
      "sort --key=2 --reverse a",
      "uniq -c in",
      "uniq -f 1 -w 5 in",
      "file -m magic a",
      "diff -ur a b",
      "rg -i --no-config x",
      "find . -name x -print",
      "sed -n p f",
      "ffprobe -hide_banner -of json -show_streams -i a.wav",
    ]),
  ).toEqual([]);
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

  expect(
    covered([
      "git add -f a",
      "git push --force origin main",
      "git checkout -- a",
      "git worktree remove wt",
      "git -C /tmp/other status",
      "cd /home/someone/other && git add -A",
      "git status && rm a",
    ]),
  ).toEqual([]);
});

test("git, bun and mise only in the agent's own folder or a tracked one", () => {
  const stranger = { directory: "/tmp/work", workdir: "/home/someone/files" };

  for (const command of [
    "git status",
    "git diff",
    "git log --oneline",
    "git fetch -q",
    "git add -A",
    "dot git commit -m x",
    "mise run check",
    "bun run build",
    "bun install",
    "bun test",
  ]) {
    expect(shell(command, stranger)).toBeUndefined();
    expect(shell(command, { ...stranger, tracked: true })).toHaveLength(1);
    expect(shell(command)).toHaveLength(1);
  }

  // What only reads is no matter where
  expect(shell("cat a; grep x a", stranger)).toEqual([
    "shell cat",
    "shell grep",
  ]);
  expect(
    shell("cd .. && git add -A", { ...stranger, tracked: true }),
  ).toBeUndefined();
});

test("a program that has reading commands is covered for those and nothing that types or runs", () => {
  expect(
    shell(
      "termctrl show --recording a.termctrl --at-marker one; termctrl list --all",
    ),
  ).toEqual(["shell termctrl"]);

  expect(
    covered([
      "termctrl start demo -- sh",
      "termctrl send demo text:rm",
      "termctrl show -- rm a",
      "termctrl show demo --send enter",
      "termctrl show demo -senter",
      "termctrl show --pipe -- rm a",
      "termctrl stop demo",
      // It writes over what it's told to, so only over a video
      "termctrl video a.termctrl -o important.db",
      "termctrl video a.termctrl --out=important.db",
      "termctrl video a.termctrl -oimportant.db",
    ]),
  ).toEqual([]);

  expect(
    offered([
      "termctrl video a.termctrl",
      "termctrl video a.termctrl --out=a.webm",
    ]),
  ).toEqual([]);
});

test("asking about a program is covered only for one on the list or named by name", () => {
  expect(
    shell(
      "sed --help; git --version; termctrl start --help; which rm sh; command -v rm",
    ),
  ).toEqual([
    "help sed",
    "help git",
    "help termctrl",
    "help which",
    "help command -v",
  ]);

  expect(
    covered([
      "my-deploy --help",
      "my-deploy --version",
      "rm --help",
      "sh --version",
      "ffmpeg --help",
      "cat a --help x; rm b",
      "sh script --help",
      "ssh host rm --help",
      "env rm --help",
      "./cat --help",
      "omarchy-restart-waybar --help",
      "command rm a",
    ]),
  ).toEqual([]);
});

test("what only runs a command is judged by the command", () => {
  expect(shell("ionice -c3 nice -n 5 timeout 9 cat a")).toEqual(["shell cat"]);

  expect(
    covered([
      "ionice -c 3 rm a",
      "ionice -p 123",
      "time sh x",
      "timeout 9 termctrl start demo",
    ]),
  ).toEqual([]);
});

test("what the resources ask has to be in the line, and it has to be the user's to allow", () => {
  const asked = {
    action: "shell",
    command: "cat a",
    resources: ["cat a"],
    directory: "/tmp/work",
  };

  expect(limitedKinds(asked)).toEqual(["shell cat"]);
  expect(limitedKinds({ ...asked, resources: ["rm a.wav"] })).toBeUndefined();
  expect(limitedKinds({ ...asked, required: true })).toBeUndefined();
  expect(limitedKinds({ ...asked, save: [] })).toBeUndefined();
  expect(limitedKinds({ ...asked, action: "shell.listed" })).toBeUndefined();
});

const tool = (
  action: string,
  input: string | Readonly<Record<string, string | boolean>> = {},
  more: {
    readonly workdir?: string;
    readonly tracked?: boolean;
    readonly repoOwn?: boolean;
  } = {},
) =>
  limitedKinds({
    action,
    resources: [action.replace(/\.(?:write|bot) /, "_")],
    input,
    directory: "/tmp/work",
    workdir: "/tmp/work",
    ...more,
  });

test("only a tool placed by what it does is covered, and a new one starts out refused", () => {
  expect(tool("gh.write repo_create a private")).toEqual([
    "tool gh.write repo_create",
  ]);
  expect(tool("gh.write repo_fork a/b")).toEqual(["tool gh.write repo_fork"]);
  expect(tool("git.write fetch", { prune: false, force: false })).toEqual([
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
  expect(tool("git.write fetch", {})).toEqual(["tool git.write fetch"]);

  for (const [action, input] of [
    ["gh.write repo_create a public", {}],
    ["gh.write repo_create a private", { visibility: "public" }],
    ["gh.write repo_create a", {}],
    ["gh.write repo_create a private", "x"],
    ["git.write fetch", { prune: true }],
    ["dot.write git_commit a", { push: true }],
    ["dot.write git_commit a", { amend: true }],
    ["gh.write pr_checkout 5", { force: true }],
    ["git.write switch a", { discardChanges: true }],
  ] as const)
    expect(tool(action, input)).toBeUndefined();
});

test("what runs a folder's hooks only in the agent's own or a tracked one", () => {
  const stranger = { workdir: "/home/someone/files" };

  for (const action of [
    "gh.write pr_checkout 5",
    "git.write add",
    "git.write fetch",
    "git.write worktree_add ../b",
    "git.write switch a",
    "git.write stash_push",
    "git.write stash_apply",
    "dot.write git_commit a",
  ]) {
    expect(tool(action, {}, stranger)).toBeUndefined();
    expect(tool(action, {}, { ...stranger, tracked: true })).toHaveLength(1);
    expect(tool(action)).toHaveLength(1);
  }
});

test("a run is stopped for a while only in the user's own repository", () => {
  expect(tool("gh.write run_cancel a/b")).toBeUndefined();
  expect(tool("gh.write run_cancel a/b", {}, { repoOwn: true })).toEqual([
    "tool gh.write run_cancel",
  ]);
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

test("a card can say why there's no allow for", () => {
  const why = (command: string, workdir?: string) =>
    whyNoLimited({
      action: "shell",
      command,
      resources: [],
      directory: "/tmp/work",
      ...(workdir !== undefined && { workdir }),
    });

  expect(why("python3 x.py && cat a")).toBe(
    "this line runs a script, which could do anything",
  );
  expect(why("for f in *; do sh $f; done")).toBe(
    "this line runs a script, which could do anything",
  );
  expect(why("cat a > out")).toStartWith(
    "this line has more than plain commands",
  );
  expect(why("git show HEAD")).toStartWith("`git show` as written here");
  expect(why("cat a | ssh host")).toStartWith("`ssh` isn't on the short list");
  expect(why("my-deploy --help")).toStartWith("`my-deploy` isn't on");
  expect(why("find . -delete")).toStartWith("Upkeep can't tell that `find`");
  expect(why("mise run check", "/home/someone/files")).toStartWith(
    "`mise run` runs what that folder holds",
  );
  expect(why("git status", "/home/someone/files")).toStartWith(
    "`git status` can run what that folder's settings say",
  );
});

test("a card can say why a tool has none", () => {
  const why = (action: string, input: Readonly<Record<string, boolean>> = {}) =>
    whyNoLimited({
      action,
      resources: [],
      input,
      directory: "/tmp/work",
      workdir: "/tmp/elsewhere",
    });

  expect(why("gh.write pr_merge 5")).toStartWith("it isn't on the short list");
  expect(why("gh.write repo_create a public")).toStartWith(
    "it only covers creating private repositories",
  );
  expect(why("git.write fetch", { force: true })).toStartWith(
    "this call forces",
  );
  expect(why("git.write fetch", { prune: true })).toStartWith(
    "this call deletes",
  );
  expect(why("git.write add")).toStartWith("it works outside");
  expect(why("gh.write run_cancel a/b")).toStartWith("it only stops runs");
});
