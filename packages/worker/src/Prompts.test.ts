/**
 * Properties of how an Inbox answer reaches OpenCode and what a prompt says
 * about its call: every choice maps to one reply, a note on a denial reaches
 * the agent, a reason is never longer than a line's worth, invented or the
 * action read back, the agent's words are found a message or two back, a
 * prompt's reach is told only from what the call does, Always is offered only
 * when the tool saves it, and a prompt names the task it belongs to or none.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Option } from "effect";
import {
  detailOf,
  reasonOf,
  targetOf,
  turnBefore,
  type Asking,
  type CallFields,
  type Part,
  type RepoFacts,
} from "./PromptDetail";
import { questionBody, replyOf, taskFor } from "./Prompts";

const choices = [
  ["Allow once", "once"],
  ["Always, in upkeep", "always"],
  ["Deny", "reject"],
  ["Deny with a note", "reject"],
] as const;

propTest(
  "each choice maps to its OpenCode decision, and a note rides on a denial only",
  property(
    gen.constantFrom(...choices),
    gen.constantFrom("", "  ", "not that one"),
    ([label, decision], note) => {
      const reply = replyOf({ selected: [label], note });

      expect(Option.isSome(reply)).toBe(true);
      expect(Option.getOrNull(reply)?.decision).toBe(decision);

      const message = Option.getOrNull(reply)?.message;

      expect(message === undefined).toBe(
        decision !== "reject" || note.trim() === "",
      );
    },
  ),
);

propTest(
  "no choice and no note is no answer, and a lone note denies with it",
  property(gen.constantFrom("", " ", "use the other path"), (note) => {
    const reply = replyOf({ selected: [], other: note });

    expect(Option.isSome(reply)).toBe(note.trim() !== "");

    if (note.trim() !== "")
      expect(Option.getOrNull(reply)?.decision).toBe("reject");
  }),
);

const asked = { action: "shell", resources: ["timeout *"] } as const;

propTest(
  "a reason is the request's own message when it says more than the action, and is always a short line",
  property(
    gen.oneOf(
      gen.string({ maxLength: 600 }),
      gen.constantFrom("shell timeout *", "  ", "Retrying after the timeout"),
    ),
    (message) => {
      const reason = reasonOf({ message, ...asked }, []);

      const words = message
        .trim()
        .toLowerCase()
        .split(/[\s._:,]+/);

      const repeats =
        message.trim() === "" ||
        words.every((word) => ["shell", "timeout", "*", ""].includes(word));

      expect(reason === null).toBe(repeats);
      expect((reason ?? "").length).toBeLessThanOrEqual(240);
    },
  ),
);

const call = (input: CallFields, id = "t1"): Part => ({
  type: "tool",
  id,
  name: "execute",
  state: { input },
});

const source = { messageID: "m2", id: "t1" } as const;

propTest(
  "without a message, the words before the tool call explain it, never words after, and nothing is made up",
  property(gen.constantFrom("before", "after"), (where) => {
    const said: Part = { type: "text", text: "Pushing the fix" };
    const tool = call({ path: "/var/log/pacman.log" });

    const reason = reasonOf(
      { source, ...asked },
      where === "before" ? [said, tool] : [tool, said],
    );

    expect(reason).toBe(where === "before" ? "Pushing the fix" : null);
  }),
);

propTest(
  "a retried call with no words is explained by the turn's earlier words, back to your message and no further",
  property(
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (earlierText, earlierReasoning, oldText) => {
      const messages = [
        { id: "m2", type: "assistant", content: [call({ code: "retry" })] },
        {
          id: "m1",
          type: "assistant",
          content: [
            ...(earlierReasoning
              ? [{ type: "reasoning", text: "Thinking about the clone" }]
              : []),
            ...(earlierText
              ? [{ type: "text", text: "Let me clone it to look closely." }]
              : []),
            call({ code: "first try" }, "t0"),
          ],
        },
        { id: "u1", type: "user", content: null },
        {
          id: "m0",
          type: "assistant",
          content: oldText ? [{ type: "text", text: "Earlier work" }] : [],
        },
      ];

      const parts = messages[0]?.content ?? [];
      const earlier = turnBefore(messages, "m2");

      expect(earlier.length).toBe(1);
      expect(reasonOf({ source, ...asked }, parts, earlier)).toBe(
        earlierText
          ? "Let me clone it to look closely."
          : earlierReasoning
            ? "Thinking about the clone"
            : null,
      );
    },
  ),
);

propTest(
  "a call with no words has no reason, never the action read back as `Needs X on X`",
  property(
    gen.constantFrom(
      ["shell", ["git push origin main"]],
      ["gh.write repo_clone octo/demo", ["gh_repo_clone octo/demo"]],
      ["edit", ["/work/a.ts"]],
    ),
    ([action, resources]) => {
      expect(
        reasonOf({ action, resources, source }, [
          call({ command: "timeout 1 true" }),
        ]),
      ).toBeNull();
    },
  ),
);

const home = "/home/user";

/** What a prompt shows, from a request in `/home/user` and what GitHub said. */
const detail = (
  request: Omit<Asking, "directory"> & { readonly directory?: string },
  parts: ReadonlyArray<Part> = [],
  facts: Readonly<Record<string, RepoFacts>> = {},
  remotes: ReadonlyMap<string, string> = new Map(),
) => {
  const asking = { directory: home, ...request };

  return detailOf(
    asking,
    targetOf(asking, parts),
    new Map(Object.entries(facts)),
    remotes,
  );
};

const clone = {
  action: "gh.write repo_clone R44VC0RP/wrapped",
  resources: ["gh_repo_clone R44VC0RP/wrapped"],
  save: ["gh_repo_clone R44VC0RP/wrapped"],
  metadata: {
    command:
      "gh repo clone R44VC0RP/wrapped /tmp/opencode/wrapped-roast/wrapped/wrapped",
  },
  source,
} as const;

test("a clone says what it runs, that it lands outside the session folder, and that nothing leaves the machine", () => {
  expect(
    detail(clone, [call({ code: "retry" })], {
      "r44vc0rp/wrapped": { private: false, size: 1229 },
    }),
  ).toEqual({
    command:
      "gh repo clone R44VC0RP/wrapped /tmp/opencode/wrapped-roast/wrapped/wrapped",
    where: "/tmp/opencode/wrapped-roast/wrapped/wrapped (outside /home/user)",
    exposure:
      "Local only: clones public GitHub repo R44VC0RP/wrapped (1.2 MB) to disk; nothing pushed or published",
    reach: "local",
    savesAlways: true,
  });

  // Offline, or without `gh`, it still says what it can and no more
  expect(detail(clone).exposure).toBe(
    "Local only: clones GitHub repo R44VC0RP/wrapped to disk; nothing pushed or published",
  );
});

test("the Inbox card reads as one clean headline and a line for each thing worth knowing", () => {
  const prompt = (savesAlways: boolean): Domain.PermissionPrompt => ({
    id: "per_1",
    session: "ses_1",
    title: "Coordinator: General",
    directory: home,
    action: clone.action,
    resources: clone.resources,
    reason: "Let me clone it to look closely.",
    ...detail(clone, [], {
      "r44vc0rp/wrapped": { private: false, size: 1229 },
    }),
    savesAlways,
  });

  expect(questionBody(prompt(true), null)).toBe(
    [
      "### Coordinator: General is waiting on permission",
      "",
      ":::question",
      "Allow gh.write repo_clone R44VC0RP/wrapped?",
      "",
      "Session: Coordinator: General (ses_1)",
      "Runs: gh repo clone R44VC0RP/wrapped /tmp/opencode/wrapped-roast/wrapped/wrapped",
      "Where: /tmp/opencode/wrapped-roast/wrapped/wrapped (outside /home/user)",
      "Exposure: Local only: clones public GitHub repo R44VC0RP/wrapped (1.2 MB) to disk; nothing pushed or published",
      "Why: Let me clone it to look closely.",
      "Always is saved for the user project, not everywhere.",
      "",
      "- [ ] Allow once",
      "- [ ] Always, in user",
      "- [ ] Deny",
      "- [ ] Deny with a note",
      "Stopped: the agent waits on this",
      ":::",
    ].join("\n"),
  );

  // A tool that saves nothing for Always isn't offered it
  const asksEveryTime = questionBody(prompt(false), null);

  expect(asksEveryTime).not.toContain("- [ ] Always");
  expect(asksEveryTime).toContain(
    "Always isn't offered: this tool asks every time.",
  );
  expect(detail({ ...clone, save: [] }).savesAlways).toBe(false);

  const unsaved = {
    action: clone.action,
    resources: clone.resources,
    metadata: clone.metadata,
    source,
  };

  expect(detail(unsaved).savesAlways).toBe(false);
});

test("a Code Mode call without a command line shows the call itself", () => {
  const code = `const out = await tools.gh.repo_clone({ repo: "octo/demo", directory: "/tmp/demo" });\nreturn out;`;

  expect(
    detail(
      {
        action: "gh.write repo_clone octo/demo",
        resources: ["gh_repo_clone octo/demo"],
        source,
      },
      [call({ code })],
    ).command,
  ).toBe(`tools.gh.repo_clone({ repo: "octo/demo", directory: "/tmp/demo" })`);
});

const shell = (command: string, workdir = home) =>
  [
    { action: "shell", resources: [command], save: [`${command} *`], source },
    [call({ command, workdir })],
  ] as const;

const publicRepo = { "octo/demo": { private: false, size: 10 } };
const privateRepo = { "octo/demo": { private: true, size: 10 } };

/** Each kind of call, and the reach and exposure it shows. */
const reaches: ReadonlyArray<
  readonly [string, ReturnType<typeof detail>["reach"], string | null]
> = [
  [
    "github-public",
    "public",
    "External (public): comments on public GitHub repo octo/demo",
  ],
  [
    "github-private",
    "external",
    "External (private): comments on private GitHub repo octo/demo",
  ],
  ["github-unknown", "external", "External: comments on GitHub repo octo/demo"],
  [
    "github-bot",
    "public",
    "External (public): comments on public GitHub repo octo/demo, as the bot account",
  ],
  [
    "push-public",
    "public",
    "External (public): pushes commits to public GitHub repo octo/demo",
  ],
  ["push-unknown", "external", "External: pushes commits to the origin remote"],
  ["npm-publish", "public", "Public: publishes a package to its registry"],
  [
    "funnel",
    "public",
    "Public: opens a port to the internet through Tailscale Funnel",
  ],
  ["serve", "external", "External: serves a port to the tailnet"],
  [
    "listen",
    "external",
    "External: listens on every network interface at port 5173",
  ],
  ["ssh", "external", "External: runs a command on box"],
  ["curl-post", "external", "External: sends data to example.com"],
  [
    "webfetch",
    "external",
    "Network read: fetches example.com; sends nothing but the request",
  ],
  [
    "bucket-public",
    "public",
    "Public: puts public/shot.png in the bucket's public/ folder, served on the web",
  ],
  [
    "bucket-private",
    "external",
    "External (private): puts private/notes.md in the bucket's private/ folder; not public",
  ],
  [
    "artifact-public",
    "public",
    'Public: publishes "Report" to cloudflare, where anyone can see it',
  ],
  [
    "artifact-private",
    "external",
    'External (private): publishes "Report" to cloudflare',
  ],
  [
    "edit-outside",
    "local",
    "Local only: changes files outside the session folder; nothing leaves this machine",
  ],
  [
    "external-directory",
    "local",
    "Local only: reads files outside the session folder; nothing leaves this machine",
  ],
  [
    "rm-inside",
    "local",
    "Local only: changes files inside the session folder; nothing leaves this machine",
  ],
  [
    "home-assistant",
    "external",
    "External: acts on Home Assistant, which runs the home",
  ],
  ["unknown", null, null],
];

const requestFor = (kind: string): Parameters<typeof detail> => {
  const comment = {
    action: "gh.write pr_comment octo/demo#12",
    resources: ["gh_pr_comment octo/demo#12"],
    save: ["gh_pr_comment octo/demo#12"],
  };

  switch (kind) {
    case "github-public":
      return [comment, [], publicRepo];
    case "github-private":
      return [comment, [], privateRepo];
    case "github-unknown":
      return [comment];
    case "github-bot":
      return [
        { ...comment, action: "gh.bot pr_comment octo/demo#12" },
        [],
        publicRepo,
      ];
    case "push-public":
      return [
        ...shell("git push origin main", `${home}/demo`),
        publicRepo,
        new Map([[`${home}/demo\norigin`, "octo/demo"]]),
      ];
    case "push-unknown":
      return [...shell("git push")];
    case "npm-publish":
      return [...shell("npm publish --access public")];
    case "funnel":
      return [...shell("tailscale funnel 8080")];
    case "serve":
      return [...shell("tailscale serve --bg 8080")];
    case "listen":
      return [...shell("bun run dev --host 0.0.0.0 --port 5173")];
    case "ssh":
      return [...shell("ssh box uptime")];
    case "curl-post":
      return [...shell("curl -X POST https://example.com/hook -d @body.json")];
    case "webfetch":
      return [
        {
          action: "webfetch",
          resources: ["https://example.com/page"],
          metadata: { url: "https://example.com/page" },
        },
      ];
    case "bucket-public":
      return [
        {
          action: "files.write upload public/shot.png",
          resources: ["files_upload public/shot.png"],
        },
      ];
    case "bucket-private":
      return [
        {
          action: "files.write upload private/notes.md",
          resources: ["files_upload private/notes.md"],
        },
      ];
    case "artifact-public":
    case "artifact-private": {
      const visibility = kind === "artifact-public" ? "public" : "private";

      return [
        {
          action: "artifact_publish",
          resources: [`cloudflare:${visibility}`],
          metadata: {
            title: "Report",
            provider: "cloudflare",
            destination: "cloudflare",
            visibility,
          },
        },
      ];
    }

    case "edit-outside":
      return [
        {
          action: "edit",
          resources: ["/etc/hosts"],
          metadata: { files: [{ file: "/etc/hosts" }] },
        },
      ];
    case "external-directory":
      return [{ action: "external_directory", resources: ["/tmp/opencode/*"] }];
    case "rm-inside":
      return [...shell("rm -rf dist")];
    case "home-assistant":
      return [
        {
          action: "ha-bridge.write call_action light.desk",
          resources: ["ha-bridge_call_action light.desk"],
        },
      ];
    default:
      return [...shell("some-tool --frobnicate")];
  }
};

propTest(
  "a prompt's reach and exposure come from what the call does, and are none when it can't be told",
  property(gen.constantFrom(...reaches), ([kind, reach, exposure]) => {
    const shown = detail(...requestFor(kind));

    expect({ kind, reach: shown.reach, exposure: shown.exposure }).toEqual({
      kind,
      reach,
      exposure,
    });
    expect(shown.exposure === null).toBe(shown.reach === null);
    expect(shown.exposure ?? "").not.toMatch(/—| – /);
  }),
);

propTest(
  "a local path says it's outside the session folder exactly when it is",
  property(
    gen.constantFrom(
      "notes.md",
      "./src/a.ts",
      "../elsewhere/a.ts",
      `${home}/project/a.ts`,
      "/tmp/x/y.txt",
      `${home}2/a.ts`,
    ),
    gen.constantFrom(home, `${home}/project`),
    (path, directory) => {
      const shown = detail({
        action: "edit",
        resources: [path],
        directory,
      });

      const absolute = path.startsWith("/")
        ? path
        : new URL(path, `file://${directory}/`).pathname;

      const outside = !(
        absolute === directory || absolute.startsWith(`${directory}/`)
      );

      expect(shown.where?.includes("(outside ") ?? false).toBe(outside);
      expect(shown.reach).toBe("local");
    },
  ),
);

const session = "ses_d8155236cffeV9kC10ZUM4Qdbr";

const promptOf = (
  action: string,
  resources: ReadonlyArray<string>,
): Domain.PermissionPrompt => ({
  id: "per_1",
  session,
  title: "Coordinator: Home Assistant",
  directory: "/work",
  action,
  resources,
  reason: null,
  command: null,
  where: null,
  exposure: null,
  reach: null,
  savesAlways: true,
});

const editPrompt = promptOf("gh.write comment_edit timmo001/system-bridge", [
  "gh_comment_edit timmo001/system-bridge",
]);

const plainPrompt = promptOf("bash", ["git status"]);

const taskGen = gen
  .record({
    id: gen.constantFrom("t1", "t2", "t3", "t4"),
    title: gen.constantFrom(
      "Frontend: optimising skills for artifact use",
      "System Bridge: edit the release comment",
      "Permission prompts",
    ),
    repo: gen.option(
      gen.constantFrom("timmo001/system-bridge", "timmo001/upkeep"),
    ),
    linked: gen.bool(),
    at: gen.int({ min: 1, max: 5 }),
    ended: gen.bool(),
  })
  .map((one): Domain.Task => ({
    id: one.id,
    title: one.title,
    state: "working",
    summary: null,
    links: [
      ...(one.linked
        ? [
            {
              kind: "session" as const,
              ref: session,
              machine: null,
              at: one.at,
            },
          ]
        : []),
      ...(one.repo === undefined
        ? []
        : [
            {
              kind: "issue" as const,
              ref: `${one.repo}#1`,
              machine: null,
              at: 0,
            },
          ]),
    ],
    createdAt: 0,
    updatedAt: 0,
    endedAt: one.ended ? 1 : null,
  }));

propTest(
  "a prompt names an open task its session is linked to, the same whatever the order",
  property(
    gen.array(taskGen, { minLength: 0, maxLength: 5 }),
    gen.constantFrom(editPrompt, plainPrompt),
    (tasks, prompt) => {
      const picked = taskFor(tasks, prompt);

      if (picked !== null) {
        expect(picked.endedAt).toBeNull();
        expect(
          picked.links.some(
            (link) => link.kind === "session" && link.ref === session,
          ),
        ).toBe(true);
      }

      expect(taskFor(tasks.toReversed(), prompt)?.id).toBe(picked?.id);
    },
  ),
);

propTest(
  "a prompt on a repo names the one linked task about that repo, however recently the others were linked",
  property(
    gen.int({ min: 1, max: 9 }),
    gen.int({ min: 1, max: 9 }),
    (frontendAt, bridgeAt) => {
      const link = (at: number) => ({
        kind: "session" as const,
        ref: session,
        machine: null,
        at,
      });

      const tasks: ReadonlyArray<Domain.Task> = [
        {
          id: "frontend",
          title: "Frontend: optimising skills for artifact use",
          state: "working",
          summary: null,
          links: [link(frontendAt)],
          createdAt: 0,
          updatedAt: 0,
          endedAt: null,
        },
        {
          id: "01M9ZCF8AA8V75QM6RTXQ2PSFJ",
          title: "System Bridge: edit the release comment",
          state: "working",
          summary: null,
          links: [link(bridgeAt)],
          createdAt: 0,
          updatedAt: 0,
          endedAt: null,
        },
      ];

      expect(taskFor(tasks, editPrompt)?.id).toBe("01M9ZCF8AA8V75QM6RTXQ2PSFJ");

      // With no repo to go by, the latest link wins, and a tie names none
      const plain = plainPrompt;

      expect(taskFor(tasks, plain)?.id ?? null).toBe(
        frontendAt === bridgeAt
          ? null
          : frontendAt > bridgeAt
            ? "frontend"
            : "01M9ZCF8AA8V75QM6RTXQ2PSFJ",
      );
    },
  ),
);
