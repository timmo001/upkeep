import { expect, test } from "bun:test";
import type { Schema } from "effect";
import {
  permissionCard,
  permissionContext,
  permissionNotification,
} from "./permission-format.ts";
import { redactSecrets } from "./redact.ts";

/** A prompt as OpenCode raises it, with the call that raised it. */
const read = (
  name: string,
  input: Schema.Json,
  extra: {
    readonly action?: string;
    readonly resources?: ReadonlyArray<string>;
    readonly metadata?: Readonly<Record<string, Schema.Json>>;
    readonly state?: Readonly<Record<string, Schema.Json>>;
  } = {},
) =>
  permissionContext({
    request: {
      id: "per_1",
      action: extra.action ?? name,
      resources: extra.resources ?? [],
      metadata: extra.metadata,
      source: { messageID: "msg_1", id: "call_1" },
    },
    messages: [
      {
        id: "msg_1",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "call_1",
            name,
            state: {
              status: "running",
              input,
              ...(extra.state !== undefined && { metadata: extra.state }),
            },
          },
        ],
      },
    ],
    sessionTitle: "Build",
    machine: "Station",
    directory: "/work",
  });

test("a secret is hidden and the name it's passed by stays", () => {
  const hidden = [
    [
      "UPKEEP_TOKEN=upk_abcdefghij0123456789 upkeep log",
      "UPKEEP_TOKEN=[redacted] upkeep log",
    ],
    ['export GH_TOKEN="not-a-real-value"', "export GH_TOKEN=[redacted]"],
    [
      "curl -H 'Authorization: Bearer abc.def-123456'",
      "curl -H 'Authorization: Bearer [redacted]'",
    ],
    [
      "git clone https://me:hunter22@example.com/r",
      "git clone https://me:[redacted]@example.com/r",
    ],
    [
      "curl -u me:hunter22 https://example.com",
      "curl -u me:[redacted] https://example.com",
    ],
    ['{"password": "correct horse"}', '{"password": [redacted]}'],
    ["gh auth login ghp_abcdefghij0123456789", "gh auth login [redacted]"],
  ] as const;

  expect(hidden.map(([text]) => redactSecrets(text))).toEqual(
    hidden.map(([, made]) => made),
  );

  const kept = [
    "GH_TOKEN=$(gh auth token) gh pr list --sort-key name",
    'token = os.environ["TOKEN"]',
    "docker run -u 1000:1000 image",
    "cat ~/.ssh/known_hosts | grep -n api_key=",
  ];

  expect(kept.map(redactSecrets)).toEqual(kept);
});

test("a command keeps its line breaks, and an inline script is shown on its own", () => {
  const command = `G=~/sim; python3 - <<'E'\nimport pathlib\nprint("\`\`\`")\nE\ncp a b\ngit status`;

  const made = read(
    "shell",
    { command },
    {
      resources: ["python3 -", "cp a b", "git status"],
    },
  );

  expect(made.code).toBe(command);
  expect(made.scripts?.map((script) => [script.language, script.code])).toEqual(
    [["python", 'import pathlib\nprint("```")']],
  );
  expect(made.sentence).toBe("Run a Python script and 2 commands");
  // The fence is longer than the backticks inside
  expect(permissionCard(made, { choices: [] })).toContain("````python\n");

  const scripts = [
    ["ssh box 'bash -s' <<EOF\nls\nuptime\nEOF", "bash", "ls\nuptime"],
    [
      'bun -e "const a = 1;\nconsole.log(a)"',
      "ts",
      "const a = 1;\nconsole.log(a)",
    ],
    ["timeout 5 sh -c $'echo a\\necho b'", "bash", "echo a\necho b"],
  ] as const;

  expect(
    scripts.map(([given]) => {
      const [script] = read("shell", { command: given }).scripts ?? [];

      return [given, script?.language, script?.code];
    }),
  ).toEqual(scripts.map((each) => [...each]));
});

test("a block with a line the Inbox reads as the card's own goes in a quote, whole", () => {
  const command = "cat > notes.md <<'E'\n:::\n- [ ] a task\nRecommended: no\nE";
  const card = permissionCard(read("shell", { command }), { choices: [] });

  expect(card).toContain(
    "> ```bash\n> cat > notes.md <<'E'\n> :::\n> - [ ] a task\n> Recommended: no\n> E\n> ```\n",
  );
  // Only the card's own lines end it
  expect(card.match(/^:::$/gm)).toHaveLength(1);
  expect(
    permissionCard(read("shell", { command: "git status" }), { choices: [] }),
  ).toContain("\n```bash\ngit status\n```\n");
});

test("the running call of a script is the one shown, and the whole script when that isn't plain", () => {
  const calls = (...tools: ReadonlyArray<string>) => ({
    toolCalls: tools.map((tool) => ({
      tool,
      status: "running",
      input: { repo: "o/r", title: "Fix it", head: "me:fix", base: "dev" },
    })),
  });

  const one = read(
    "execute",
    { code: "await Promise.all([])" },
    {
      action: "gh.write pr_create o/r",
      state: calls("git.fetch", "gh.pr_create"),
    },
  );

  expect(one.sentence).toBe("Open a pull request on `o/r`");
  expect(one.detail).toBe('"Fix it", from me:fix into dev');
  expect(one.code).toStartWith('await tools.gh.pr_create({\n  repo: "o/r",\n');
  expect(one.refs).toMatchObject({ repo: "o/r", branches: ["fix"] });

  const either = read(
    "execute",
    { code: "await Promise.all([])" },
    {
      action: "gh.write pr_create o/r",
      state: calls("gh.pr_create", "gh.pr_create"),
    },
  );

  expect(either.code).toBe("await Promise.all([])");
});

test("a long command makes a short push with no markdown", () => {
  const command = `bun -e "${"console.log('x');\n".repeat(400)}"`;

  const push = permissionNotification(
    read("shell", { command }, { resources: [command] }),
  );

  expect(JSON.stringify(push).length).toBeLessThan(500);
  expect(JSON.stringify(push)).not.toMatch(/`|per_/);
});

test("an edit shows the service's own diff", () => {
  const patch = "--- a.kt\n+++ a.kt\n@@ -1 +1 @@\n-a\n+b\n";

  const made = read(
    "edit",
    { path: "/work/a.kt" },
    {
      resources: ["a.kt"],
      metadata: { files: [{ patch, additions: 1, deletions: 1 }] },
    },
  );

  expect([made.sentence, made.language, made.code, made.detail]).toEqual([
    "Edit `a.kt`",
    "diff",
    patch.trimEnd(),
    "+1 / -1 lines",
  ]);
});
