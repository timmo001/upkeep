import { expect, test } from "bun:test";
import { Schema } from "effect";
import { CoordinatorId, InboxThreadId, SessionId } from "../ids.ts";
import {
  codeCap,
  literal,
  calledWith,
  scriptedCall,
  permissionCard,
  permissionContext,
  permissionNotification,
} from "./permission-format.ts";
import { redactSecrets } from "./redact.ts";

const threadId = Schema.decodeSync(InboxThreadId);
const coordinatorId = Schema.decodeSync(CoordinatorId);
const sessionId = Schema.decodeSync(SessionId);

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

test("each shape of secret is hidden, and no more than the secret", () => {
  // [as typed, as shown]
  const hidden = [
    [
      'curl -H "Cookie: a=1; session=abc123def" https://example.com',
      'curl -H "Cookie: [redacted]" https://example.com',
    ],
    [
      `curl -H 'Authorization: Digest username="me", response="abc123"' x`,
      "curl -H 'Authorization: Digest [redacted]' x",
    ],
    [
      'curl --header="Set-Cookie: a=1; b=2" x && ls',
      'curl --header="Set-Cookie: [redacted]" x && ls',
    ],
    [
      "curl --header=X-Api-Key:abcdefgh x",
      "curl --header=X-Api-Key:[redacted] x",
    ],
    [
      'cat <<E\nCookie: a=1; s=2\nAuthorization: Digest a="b", c="d"\nE',
      "cat <<E\nCookie: [redacted]\nAuthorization: Digest [redacted]\nE",
    ],
    [
      'printf "GET /\\r\\nCookie: a=1; s=2\\r\\n" | nc host 80',
      'printf "GET /\\r\\nCookie: [redacted]\\r\\n" | nc host 80',
    ],
    [
      '{"Cookie": "a=1; session=x", "n": 1}',
      '{"Cookie": "[redacted]", "n": 1}',
    ],
    [
      '-H "Authorization: Bearer abc\\\ndefghijkl" next',
      '-H "Authorization: Bearer [redacted]" next',
    ],
    [
      "password=correcthorsebatterystaple echo hi",
      "password=[redacted] echo hi",
    ],
    ["curl 'x?token=mytokenvalue&a=b'", "curl 'x?token=[redacted]&a=b'"],
    ["password: correcthorsebatterystaple", "password: [redacted]"],
    ['-H "X-Custom-Token: supersecret" x', '-H "X-Custom-Token: [redacted]" x'],
    ["password=correct\\\nhorsebattery next", "password=[redacted] next"],
    ["--password \\\n  correcthorse next", "--password \\\n  [redacted] next"],
    ["x --client-secret abcdefgh y", "x --client-secret [redacted] y"],
    ["echo ghp_abcdefghij\\\n0123456789 ok", "echo [redacted] ok"],
    [
      `curl -d '{"password":"correcthorse","a":1}' x`,
      `curl -d '{"password":[redacted],"a":1}' x`,
    ],
    [
      'curl -d "{\\"password\\":\\"correcthorse\\",\\"a\\":1}" x',
      'curl -d "{\\"password\\":[redacted],\\"a\\":1}" x',
    ],
    ["curl -u admin:123456 x", "curl -u admin:[redacted] x"],
    [
      "t=$(curl -u a:123456)&&curl -b s=abcdef;ls",
      "t=$(curl -u a:[redacted])&&curl -b [redacted];ls",
    ],
    ["curl -su 'admin:12 34' x", "curl -su 'admin:[redacted]' x"],
    [
      "curl x \\\n  --user=1000:123456 -s",
      "curl x \\\n  --user=1000:[redacted] -s",
    ],
    [
      "docker run -u 1000:1000 curlimages/curl -u a:123456 x",
      "docker run -u 1000:1000 curlimages/curl -u a:[redacted] x",
    ],
    ["curl --cookie 'sid=abcdef; a=b' x", "curl --cookie '[redacted]' x"],
    ["curl -b sid=abcdef -c jar x", "curl -b [redacted] -c jar x"],
    ["PGPASSWORD=letmein psql", "PGPASSWORD=[redacted] psql"],
    ["MYSQL_PWD='pass word' mysqldump db", "MYSQL_PWD=[redacted] mysqldump db"],
    [
      "mysql -P 3306 -u root -psecret app && mkdir -p build",
      "mysql -P 3306 -u root -p[redacted] app && mkdir -p build",
    ],
    [
      "sshpass -p hunter2 ssh -p 22 me@h",
      "sshpass -p [redacted] ssh -p 22 me@h",
    ],
    ["gpg --passphrase hunter -d f", "gpg --passphrase [redacted] -d f"],
    ["docker login -u me -p hunter2 r", "docker login -u me -p [redacted] r"],
    ["git push glpat-abcdefghij1234567890", "git push [redacted]"],
    ["echo npm_abcdefghijklmnopqrstuvwxyz0123456789", "echo [redacted]"],
    [
      "curl https://hooks.slack.com/services/T000/B000/abcdef -d x",
      "curl https://hooks.slack.com/services/[redacted] -d x",
    ],
    [
      "echo sk_live_abcdefghij123456 sk-proj-abcdefghij1234567890",
      "echo [redacted] [redacted]",
    ],
    [
      "echo AKIAIOSFODNN7EXAMPLE ASIAIOSFODNN7EXAMPLE",
      "echo [redacted] [redacted]",
    ],
    [
      "aws configure set aws_secret_access_key wJalrXUtnFEMI/K7MDENG",
      "aws configure set aws_secret_access_key [redacted]",
    ],
    [
      "aws_secret_access_key = abcdefgh\nAws_Session_Token=abcdefgh",
      "aws_secret_access_key = [redacted]\nAws_Session_Token=[redacted]",
    ],
    [
      "STRIPE_SECRET_KEY_LIVE=abc12345 x",
      "STRIPE_SECRET_KEY_LIVE=[redacted] x",
    ],
    ["GITHUB_TOKEN_READ_ONLY=abc12345", "GITHUB_TOKEN_READ_ONLY=[redacted]"],
    ["API_KEY_V1_PROD=abc12345 ./run", "API_KEY_V1_PROD=[redacted] ./run"],
    ["DB_PASS=abc12345 psql", "DB_PASS=[redacted] psql"],
    ["PASS=abc12345 ./run", "PASS=[redacted] ./run"],
    ["curl --oauth2-bearer=abc12345 x", "curl --oauth2-bearer=[redacted] x"],
    [
      "wget --http-password abc12345 --proxy-password=abc12345 x",
      "wget --http-password [redacted] --proxy-password=[redacted] x",
    ],
    [
      "wget --ftp-password abc12345 --http-password=abc12345 x",
      "wget --ftp-password [redacted] --http-password=[redacted] x",
    ],
    [
      "redis-cli -h localhost -a abc12345 PING",
      "redis-cli -h localhost -a [redacted] PING",
    ],
    [
      "curl https://admin:p@ssword123@example.com/api",
      "curl https://admin:[redacted]@example.com/api",
    ],
    [
      "curl https://admin:@ssword123@example.com?to=a@example.com",
      "curl https://admin:[redacted]@example.com?to=a@example.com",
    ],
  ] as const;

  const made = hidden.map(([text]) => redactSecrets(text));

  expect(made).toEqual(hidden.map(([, shown]) => shown));
  // The server hides what a worker already has
  expect(made.map(redactSecrets)).toEqual(made);

  const kept = [
    "token = sys.argv[1]",
    "password=$PASS",
    "token: string",
    "  token: string;\n  password: Schema.String,\n  secret: userSecret,",
    "const token = getToken()",
    "f(password=password, token=auth_token)",
    "token = self.token",
    'token = os.environ["TOKEN"]',
    'TOKEN = os.environ["TOKEN"]',
    "{ authorization: req.headers.authorization, cookie: userCookie }",
    "  cookie: req.headers.cookie,",
    "  authorization: string;",
    'curl -H "Cookie: session=$SESSION" x',
    'curl -H "Authorization: Bearer $TOKEN" x',
    'grep "password=" notes.txt && echo "done"',
    "grep -n 'token:' a.ts; echo 'x'",
    'echo "token=" + token',
    "grep '-----BEGIN PRIVATE KEY-----' f && rm g",
    "permissions:\n  id-token: write\n  secrets: inherit",
    "docker build --secret id=npmrc,src=.npmrc .",
    "Check the token: rotation is due",
    "docker run --user 1000:1000 -p 8080:80 image",
    "git checkout -b fix=1",
    "curl -b cookies.txt x",
    "sshpass -e ssh -p 22 me@host",
    'mysql -p"$PASS" app',
    "unset AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN",
    "echo npm_config_registry",
    "API_TOKEN_FILE=/run/secrets/token STRIPE_SECRET_KEY_PATH=keys/live x",
    "PASS: 12\nPASS src/a.test.ts",
    "curl 'https://me:$PASS@example.com?to=a@example.com'",
    "curl https://example.com:443/npm/@scope/package?to=a@example.com",
    "redis-cli -a $REDIS_PASSWORD PING",
  ];

  expect(kept.map(redactSecrets)).toEqual(kept);
});

test("a long inline script has the room first, and what's left out is counted once", () => {
  const script = "x = 1\n".repeat(12_000).trimEnd();
  const command = `python3 - <<'E'\n${script}\nE`;

  const made = read("shell", { command });
  const shown = made.scripts?.[0]?.code ?? "";

  expect(shown.length).toBe(codeCap - 2000);
  expect(made.code).toBe(command.slice(0, 2000));
  // All that goes unread is past where the script is cut
  expect(made.truncated).toBe(
    `Cut at ${codeCap} characters: ${command.length - command.indexOf(script) - shown.length} more aren't shown here.`,
  );

  const two = read("shell", {
    command: `${command}\npython3 - <<'F'\n${script}\nF`,
  });

  // One with no room left is left off rather than shown empty
  expect(two.scripts?.map((each) => each.code.length)).toEqual([
    codeCap - 2000,
  ]);
});

test("the heading names the program that runs, past wrappers, their options and variables", () => {
  const real = `exec env -i PATH="$PATH" HOME=$G/home UPKEEP_PORT=47291 "$(mise which bun)" /x/packages/cli/src/index.ts serve > $G/server.log 2>&1`;

  const cases = [
    [`G=/x; ${real}`, "Run `bun index.ts`"],
    ["env -u A -C /tmp -- B=1 rg x", "Run `rg`"],
    ["env -S 'B=1 rg x'", "Run `rg`"],
    ["/usr/bin/env -i", "Run `env`"],
    ["nohup nice -n 5 timeout -s KILL 5m setsid -w rg x", "Run `rg`"],
    ["command rg x", "Run `rg`"],
    ["command -v rg", "Run `command`"],
    ["$G/bin/rg x", "Run `rg`"],
    [`env -i "$TOOL" serve`, "Run a program it doesn't name"],
    [
      `G=/x; "$TOOL" x; git status`,
      "Run 2 commands (a program it doesn't name, `git status`)",
    ],
  ];

  expect(
    cases.map(([command]) => [
      command,
      read("shell", { command: command ?? "" }).sentence,
    ]),
  ).toEqual(cases);

  // As OpenCode lists it, with the lookup as a command of its own
  expect(
    read(
      "shell",
      { command: `G=/x; ${real}` },
      {
        resources: [real, "mise which bun"],
      },
    ).sentence,
  ).toBe("Run `bun index.ts`");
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

const asked = {
  id: "per_1",
  sentence: "Run `git status`",
  tool: "shell",
  code: "git status",
  language: "bash",
  sessionTitle: "Fix ](https://evil.example) | [now]",
  coordinator: "Upkeep",
  machine: "Server",
  workTitle: "Close `a|b]` ](#thread=msg_evil) |",
  workThread: threadId("msg_work"),
  asker: {
    coordinator: coordinatorId("upkeep"),
    session: sessionId("ses_agent"),
  },
};

const rowsOf = (card: string) =>
  card.split("\n").filter((line) => /^\| (Asked by|Work) \|/.test(line));

test("a title can't break its link or the table, and each name links to its chat and thread", () => {
  const card = permissionCard(
    {
      ...asked,
      upkeepUrl: "https://upkeep.example.test/",
      inboxUrl: "https://inbox.example.test/",
    },
    { choices: [] },
  );

  expect(rowsOf(card)).toEqual([
    "| Asked by | [Fix \\](https:\u2060//evil.\u2060example) \\| \\[now\\]](https://upkeep.example.test/?coordinator=upkeep&session=ses_agent) ([Upkeep](https://upkeep.example.test/?coordinator=upkeep), Server) |",
    "| Work | [Close \\`a\\|b\\]\\` \\](#thread=msg\\_evil) \\|](#thread=msg_work) · [remote](https://inbox.example.test/#thread=msg_work) |",
  ]);
});

test("with no address of its own or the Inbox's, a card leaves those links out", () => {
  expect(rowsOf(permissionCard(asked, { choices: [] }))).toEqual([
    "| Asked by | Fix \\](https:\u2060//evil.\u2060example) \\| \\[now\\] (Upkeep, Server) |",
    "| Work | [Close \\`a\\|b\\]\\` \\](#thread=msg\\_evil) \\|](#thread=msg_work) |",
  ]);
});

test("a title's web or email address stays words, and never breaks the link around it", () => {
  const card = permissionCard(
    {
      ...asked,
      sessionTitle:
        "See https://work.example.test, www.b.example.test and c@example.test",
      workTitle: "Mail c@example.test about http://a.example.test `d.ts` `e|f`",
    },
    { choices: [] },
  );

  // What a person reads is the title as it was written
  expect(card.replaceAll("\u2060", "")).toContain(
    "| Work | [Mail c@example.test about http://a.example.test `d.ts` `e\\|f`](#thread=msg_work) |",
  );
  expect(card).not.toMatch(/https?:\/\/|www\.[a-z]|@[a-z]+\.[a-z]|\.ts`/);
  // Outside the table a code span's pipe shows as it is
  expect(literal("`e|f`")).toBe("`e|f`");
});

test("code that names a file stays plain, whatever follows the name", () => {
  expect(
    [
      "`Makefile:5`",
      "`Dockerfile:10-20`",
      "`Makefile#x`",
      "`src/Makefile:42:5`",
      "`src/app.ts:42:5`",
    ].map((code) => literal(code)),
  ).toEqual([
    "`Make\u2060file:5`",
    "`Docker\u2060file:10-20`",
    "`Make\u2060file#x`",
    "`src/Make\u2060file:42:5`",
    "`src/app.\u2060ts:42:5`",
  ]);
});

/** A message whose call is running, as the worker reads it. */
const running = (name: string, state: Record<string, Schema.Json>) => [
  {
    id: "msg_1",
    type: "assistant",
    content: [
      {
        type: "tool",
        id: "prt_1",
        name,
        state: { status: "running", ...state },
      },
    ],
  },
];

test("what's sent for an answer for the rest of a script is certain, or nothing", () => {
  const request = {
    id: "per_1",
    action: "home-assistant_zone__update_zone",
    resources: ["*"],
    metadata: { input: { zone_id: "shed" } },
    source: { id: "prt_1" },
  };

  const script = (
    toolCalls: ReadonlyArray<Record<string, Schema.Json>>,
    status = "running",
  ) =>
    running("execute", {
      status,
      input: { code: "" },
      metadata: { toolCalls },
    });

  expect(scriptedCall(request, script([]))).toEqual({
    tool: "home-assistant.zone__update_zone",
    input: { zone_id: "shed" },
  });

  expect([
    // Over, and cut
    scriptedCall(request, script([], "completed")),
    scriptedCall(
      { ...request, metadata: { input: "a\u2026 [3 more chars]" } },
      script([]),
    ),
  ]).toEqual([undefined, undefined]);
});

test("a record of calls that lags behind never stands in for a request's own input", () => {
  // The record still shows the call before the one that asks
  const behind = (tool: string) =>
    running("execute", {
      status: "running",
      input: { code: "" },
      metadata: {
        toolCalls: [{ tool, status: "running", input: { number: 1 } }],
      },
    });

  const mcp = {
    id: "per_2",
    action: "home-assistant_zone__update_zone",
    resources: ["*"],
    metadata: { input: { number: 2 } },
    source: { id: "prt_1" },
  };

  expect(
    scriptedCall(mcp, behind("home-assistant.zone__update_zone")),
  ).toMatchObject({ input: { number: 2 } });

  expect(
    calledWith(mcp, behind("home-assistant.zone__create_zone"), "/work").input,
  ).toEqual({ number: 2 });

  expect(
    scriptedCall(
      {
        id: "per_3",
        action: "gh.write pr_close timmo001/app#2",
        resources: ["gh_pr_close timmo001/app#2"],
        source: { id: "prt_1" },
      },
      behind("gh.pr_close"),
    ),
  ).toBeUndefined();
});

test("what a lasting answer is named from is the asking call's own", () => {
  const asking = (action: string) => ({
    id: "per_1",
    action,
    resources: [],
    source: { id: "prt_1" },
  });

  expect(
    calledWith(
      asking("shell"),
      running("shell", {
        input: { command: "git status", workdir: "packages" },
      }),
      "/work",
    ),
  ).toEqual({ command: "git status", workdir: "packages" });

  const close = { number: 5, deleteBranch: true, directory: "/elsewhere" };

  const script = running("execute", {
    input: { code: "" },
    metadata: {
      toolCalls: [{ tool: "gh.pr_close", status: "running", input: close }],
    },
  });

  expect(calledWith(asking("gh.write pr_close 5"), script, "/work")).toEqual({
    input: close,
    workdir: "/elsewhere",
  });

  // Another tool's call is running: its input says nothing of this request
  expect(calledWith(asking("git.write add"), script, "/work")).toEqual({
    workdir: "/work",
  });

  // OpenCode cuts a long string, so the call isn't whole
  const long = running("execute", {
    input: { code: "" },
    metadata: {
      toolCalls: [
        {
          tool: "gh.pr_close",
          status: "running",
          input: { number: 5, comment: "first\u2026 [3 more chars]" },
        },
      ],
    },
  });

  expect(calledWith(asking("gh.write pr_close 5"), long, "/work")).toEqual({
    workdir: "/work",
  });
});
