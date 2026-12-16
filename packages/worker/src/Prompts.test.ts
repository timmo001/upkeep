/**
 * Properties of how an Inbox answer reaches OpenCode and how a prompt's
 * reason is read: every choice maps to one reply, a note on a denial reaches
 * the agent, a reason is never longer than a line's worth or invented, and a
 * prompt names the task it belongs to or none.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Domain } from "@upkeep/api";
import { expect } from "bun:test";
import { Option } from "effect";
import { reasonOf, replyOf, taskFor } from "./Prompts";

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
  "a reason is the request's own message when it has one, and is always a short line",
  property(gen.string({ maxLength: 600 }), (message) => {
    const reason = reasonOf({ message, ...asked }, []);

    expect(reason.trim()).not.toBe("");
    expect(reason.length).toBeLessThanOrEqual(240);
  }),
);

propTest(
  "without a message, the text before the tool call explains it, never text after",
  property(gen.constantFrom("before", "after"), (where) => {
    const call = {
      type: "tool",
      id: "t1",
      name: "read",
      state: { input: { path: "/var/log/pacman.log" } },
    };

    const parts =
      where === "before"
        ? [{ type: "text", text: "Pushing the fix" }, call]
        : [call, { type: "text", text: "Pushing the fix" }];

    const reason = reasonOf(
      { source: { messageID: "m", id: "t1" }, ...asked },
      parts,
    );

    expect(reason).toBe(
      where === "before" ? "Pushing the fix" : "Reading /var/log/pacman.log",
    );
  }),
);

propTest(
  "a call with no words is described from its tool and input, or the request itself",
  property(
    gen.constantFrom(
      ["shell", { command: "timeout 1 true" }, "Running timeout 1 true"],
      ["read", { path: "/var/log/pacman.log" }, "Reading /var/log/pacman.log"],
      ["shell", {}, "Needs shell on timeout *"],
    ),
    ([name, input, said]) => {
      const reason = reasonOf(
        { source: { messageID: "m", id: "t1" }, ...asked },
        [{ type: "tool", id: "t1", name, state: { input } }],
      );

      expect(reason).toBe(said);
      expect(reasonOf({ ...asked }, [])).toBe("Needs shell on timeout *");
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
