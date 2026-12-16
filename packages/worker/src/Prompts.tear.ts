/**
 * A Tear model of the permission prompts' Inbox lifecycle (`Prompts.lifecycle`):
 * prompts appearing and aging past the patience window, being answered in the
 * Inbox, or being answered elsewhere (the OpenCode app, the dashboard, a
 * phone). Checks that each prompt is asked once and never once it's gone, an
 * Inbox answer replies to OpenCode once, and a question whose prompt was
 * answered elsewhere is withdrawn once, so nothing asks about one that's gone.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { Domain } from "@upkeep/api";
import { Effect, Option } from "effect";
import { lifecycle, type Asked, type Reply } from "./Prompts";

type Id = "p1" | "p2";

type Act =
  | { op: "appear"; id: Id }
  | { op: "age"; id: Id }
  | { op: "answerInbox"; id: Id; reply: Reply["decision"] }
  | { op: "answerElsewhere"; id: Id }
  | { op: "tick" };

interface Count {
  asks: number;
  replies: number;
  withdraws: number;
}

interface App {
  readonly tick: (
    waiting: ReadonlyArray<Domain.PermissionPrompt>,
    live: ReadonlySet<string>,
  ) => Effect.Effect<void>;
  readonly pending: Set<string>;
  readonly seen: Set<string>;
  readonly aged: Set<string>;
  readonly counts: Map<string, Count>;
  readonly inbox: Map<string, Reply["decision"]>;
  readonly violations: string[];
  ticked: boolean;
}

interface Snap {
  readonly pending: ReadonlyArray<string>;
  readonly counts: Record<string, Count>;
  readonly inbox: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<string>;
  readonly ticked: boolean;
}

const ids: ReadonlyArray<Id> = ["p1", "p2"];

const promptOf = (id: Id): Domain.PermissionPrompt => ({
  id,
  session: `ses_${id}`,
  title: null,
  directory: "/work/a",
  action: "bash",
  resources: ["git push"],
  reason: null,
});

const open = async (): Promise<App> => {
  const pending = new Set<string>();
  const aged = new Set<string>();
  const seen = new Set<string>();
  const inbox = new Map<string, Reply["decision"]>();
  const violations: string[] = [];

  const counts = new Map<string, Count>(
    ids.map((id) => [id, { asks: 0, replies: 0, withdraws: 0 }]),
  );

  const count = (id: string) =>
    counts.get(id) ?? { asks: 0, replies: 0, withdraws: 0 };

  const tick = await Effect.runPromise(
    lifecycle({
      ask: (prompt) =>
        Effect.sync((): Asked => {
          if (!pending.has(prompt.id))
            violations.push(`asked about ${prompt.id} after it was gone`);

          count(prompt.id).asks += 1;

          return { message: `m_${prompt.id}`, key: "q", project: "/p" };
        }),
      answer: (asked) =>
        Effect.sync(() => {
          const given = inbox.get(asked.message.slice(2));

          return given === undefined
            ? Option.none<Reply>()
            : Option.some<Reply>({ decision: given });
        }),
      reply: (prompt) =>
        Effect.sync(() => {
          count(prompt.id).replies += 1;
          pending.delete(prompt.id);
        }),
      withdraw: (_asked, prompt) =>
        Effect.sync(() => {
          if (pending.has(prompt.id))
            violations.push(`withdrew ${prompt.id} while it still waited`);

          count(prompt.id).withdraws += 1;
        }),
    }),
  );

  return {
    tick,
    pending,
    seen,
    aged,
    counts,
    inbox,
    violations,
    ticked: false,
  };
};

const prompts = host<App, Act, null, Snap>({
  open,
  act: async (app, a) => {
    app.ticked = false;

    switch (a.op) {
      case "appear":
        // Request ids are never reused, so one that was answered stays gone
        if (!app.seen.has(a.id)) {
          app.seen.add(a.id);
          app.pending.add(a.id);
        }

        break;

      case "age":
        if (app.pending.has(a.id)) app.aged.add(a.id);

        break;

      case "answerInbox":
        if (app.counts.get(a.id)?.asks) app.inbox.set(a.id, a.reply);

        break;

      case "answerElsewhere":
        app.pending.delete(a.id);
        app.aged.delete(a.id);

        break;

      case "tick": {
        const waiting = ids.filter(
          (id) => app.pending.has(id) && app.aged.has(id),
        );

        await Effect.runPromise(
          app.tick(waiting.map(promptOf), new Set<string>(app.pending)),
        );
        app.ticked = true;

        break;
      }
    }

    return null;
  },
  observe: (app) => ({
    pending: [...app.pending].toSorted(),
    counts: Object.fromEntries(app.counts),
    inbox: [...app.inbox.keys()].toSorted(),
    violations: [...app.violations],
    ticked: app.ticked,
  }),
});

export default test<Act, Record<string, never>, { prompts: typeof prompts }>({
  id: "permission-prompts",
  maxSteps: 18,
  hosts: { prompts },
  state: () => ({}),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "appear", id: "p1" }, 2),
      choice<Act>({ op: "appear", id: "p2" }),
      choice<Act>({ op: "age", id: "p1" }, 2),
      choice<Act>({ op: "age", id: "p2" }),
      choice<Act>({ op: "answerInbox", id: "p1", reply: "once" }),
      choice<Act>({ op: "answerInbox", id: "p1", reply: "reject" }),
      choice<Act>({ op: "answerInbox", id: "p2", reply: "always" }),
      choice<Act>({ op: "answerElsewhere", id: "p1" }),
      choice<Act>({ op: "answerElsewhere", id: "p2" }),
      choice<Act>({ op: "tick" }, 4),
    ];
  },
  act(w, a) {
    w.hosts.prompts.send(a);
  },
  check(w) {
    const snap = w.snapshots.prompts;

    expect(snap.violations, "no-ask-or-withdraw-out-of-turn").toEqual([]);

    for (const [id, count] of Object.entries(snap.counts)) {
      assert(count.asks <= 1, "asked-once", `${id} was asked ${count.asks}x`);
      assert(
        count.replies <= 1,
        "replied-once",
        `${id} was replied to ${count.replies}x`,
      );
      assert(
        count.withdraws <= 1,
        "withdrawn-once",
        `${id} was withdrawn ${count.withdraws}x`,
      );
      assert(
        count.replies === 0 || snap.inbox.includes(id),
        "reply-only-for-an-inbox-answer",
        `${id} was replied to without an Inbox answer`,
      );
      assert(
        !(count.replies > 0 && count.withdraws > 0),
        "answered-or-withdrawn",
        `${id} was both answered and withdrawn`,
      );

      // Right after a pass, a question whose prompt is gone has been settled
      if (snap.ticked && count.asks > 0 && !snap.pending.includes(id))
        assert(
          count.replies + count.withdraws === 1,
          "gone-prompt-settled",
          `${id} is gone but replies=${count.replies} withdraws=${count.withdraws}`,
        );
    }
  },
});
