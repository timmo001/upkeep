/**
 * Properties of the composer's models: the prompt history walks back and
 * forward without losing the draft or passing its ends, and keeps a draft
 * cleared with Escape; the outbox never
 * loses a message that hasn't landed, never sends out of order or two at
 * once for one coordinator, and gives back, after a reload, everything it
 * wasn't sure of; and the elapsed clock and the keyboard's inset keep to their
 * rules.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Catalog } from "@upkeep/api/sessions/Schema";
import {
  historyLimit,
  idle,
  newer,
  older,
  remember,
  setAside,
  type Recall,
} from "./history.ts";
import { clock, keyboardInset, keyboardUp } from "./lane.ts";
import {
  abandoned,
  commanded,
  decode,
  encode,
  enqueue,
  type Entry,
  mark,
  messageId,
  next,
  remove,
  retried,
  sentGrace,
  settle,
} from "./outbox.ts";
import { readSlash } from "./slash.ts";

const texts = gen.array(gen.constantFrom("a", "b", "c", "d", " e "), {
  minLength: 0,
  maxLength: 12,
});

const history = (all: ReadonlyArray<string>) =>
  all.reduce<ReadonlyArray<string>>((kept, each) => remember(kept, each), []);

propTest(
  "walking back and forward through the history returns the draft set aside",
  property(
    gen.tuple(
      texts,
      gen.constantFrom("", "draft", "more\ndraft"),
      gen.int(1, 20),
    ),
    ([sent, draft, presses]) => {
      const kept = history(sent);

      let recall: Recall = idle;
      let text: string = draft;
      let walked = 0;

      for (let press = 0; press < presses; press++) {
        const step = older(kept, recall, text);

        if (step === undefined) break;

        recall = step.recall;
        text = step.text;
        walked += 1;
      }

      expect(walked).toEqual(Math.min(presses, kept.length));

      // The oldest message the walk could reach, and nothing before the draft is lost
      if (walked > 0) expect(text).toEqual(kept[kept.length - walked] ?? "");

      for (let press = 0; press < walked; press++) {
        const step = newer(kept, recall);

        expect(step).toBeDefined();

        recall = step?.recall ?? recall;
        text = step?.text ?? text;
      }

      expect(text).toEqual(draft);
      expect(recall).toEqual(idle);
      expect(newer(kept, recall)).toBeUndefined();
    },
  ),
);

propTest(
  "the history keeps the newest messages, trimmed, without empty ones or a repeat of the last",
  property(
    gen.array(gen.string({ maxLength: 6 }), { minLength: 0, maxLength: 80 }),
    (sent) => {
      const kept = history(sent);

      expect(kept.length).toBeLessThanOrEqual(historyLimit);

      for (const [index, each] of kept.entries()) {
        expect(each).toEqual(each.trim());
        expect(each).not.toEqual("");

        if (index > 0) expect(each).not.toEqual(kept[index - 1]);
      }

      const last = sent
        .map((each) => each.trim())
        .findLast((each) => each !== "");

      expect(kept.at(-1)).toEqual(last);
    },
  ),
);

propTest(
  "a draft cleared with Escape is the newest entry and ArrowUp brings it back, once",
  property(
    gen.tuple(texts, gen.constantFrom("", "  ", "draft", " more\ndraft ", "a")),
    ([sent, draft]) => {
      const before = history(sent);
      const kept = setAside(before, draft);

      expect(kept.length).toBeLessThanOrEqual(historyLimit);

      if (draft.trim() === "") expect(kept).toEqual(before);
      else {
        expect(older(kept, idle, "")?.text).toEqual(draft.trim());
        expect(kept.filter((each) => each === draft.trim()).length).toEqual(1);
      }
    },
  ),
);

type Op =
  | { readonly op: "write"; readonly scope: "a" | "b"; readonly text: string }
  | { readonly op: "send" }
  | { readonly op: "ok"; readonly scope: "a" | "b" }
  | { readonly op: "fail"; readonly scope: "a" | "b" }
  | { readonly op: "retry" }
  | { readonly op: "edit" }
  | { readonly op: "cancel" }
  | { readonly op: "abandon" }
  | { readonly op: "land"; readonly scope: "a" | "b"; readonly text: string };

const scopes = gen.constantFrom("a" as const, "b" as const);

const ops = gen.array(
  gen.oneOf(
    gen.record({
      op: gen.constantFrom("write" as const),
      scope: scopes,
      text: gen.constantFrom("x", "y", "z"),
    }),
    gen.record({ op: gen.constantFrom("send" as const) }),
    gen.record({ op: gen.constantFrom("ok" as const), scope: scopes }),
    gen.record({ op: gen.constantFrom("fail" as const), scope: scopes }),
    gen.record({ op: gen.constantFrom("retry" as const) }),
    gen.record({ op: gen.constantFrom("edit" as const) }),
    gen.record({ op: gen.constantFrom("cancel" as const) }),
    gen.record({ op: gen.constantFrom("abandon" as const) }),
    gen.record({
      op: gen.constantFrom("land" as const),
      scope: scopes,
      text: gen.constantFrom("x", "y", "z"),
    }),
  ),
  { minLength: 0, maxLength: 40 },
);

const both = ["a", "b"] as const;

/** What goes next for a coordinator, as the outbox says it: the oldest queued message, when none is on its way. */
const due = (entries: ReadonlyArray<Entry>, scope: string) =>
  entries.some((entry) => entry.scope === scope && entry.status === "sending")
    ? undefined
    : entries.find(
        (entry) => entry.scope === scope && entry.status === "queued",
      );

/** Runs the operations the way the chat does, checking the outbox's rules after each. */
const run = (all: ReadonlyArray<Op>) => {
  let entries: ReadonlyArray<Entry> = [];
  let counter = 0;
  const transcript = { a: Array<string>(), b: Array<string>() };

  for (const each of all) {
    const before = entries;

    if (each.op === "write") {
      counter += 1;
      entries = enqueue(entries, {
        key: `k${counter}`,
        scope: each.scope,
        text: each.text,
        at: counter,
        users: transcript[each.scope],
      });
    } else if (each.op === "send") {
      for (const scope of both) {
        const ready = next(entries, scope);

        expect(ready).toEqual(due(entries, scope));

        if (ready !== undefined) entries = mark(entries, ready.key, "sending");
      }
    } else if (each.op === "ok" || each.op === "fail") {
      const sending = entries.find(
        (entry) => entry.scope === each.scope && entry.status === "sending",
      );

      if (sending !== undefined)
        entries = mark(
          entries,
          sending.key,
          each.op === "ok" ? "sent" : "failed",
          each.op === "fail" ? "no" : undefined,
        );
    } else if (each.op === "retry") {
      const failed = entries.find((entry) => entry.status === "failed");

      if (failed !== undefined) entries = retried(entries, failed.key);
    } else if (each.op === "edit") {
      const failed = entries.find((entry) => entry.status === "failed");

      if (failed !== undefined) entries = remove(entries, failed.key);
    } else if (each.op === "cancel") {
      const waiting = entries.find((entry) => entry.status === "queued");

      if (waiting !== undefined) entries = remove(entries, waiting.key);

      // Whichever message went, the queue still moves: the oldest queued one is next, failed ones passed over, unless one is on its way
      for (const scope of both)
        expect(next(entries, scope)).toEqual(due(entries, scope));
    } else if (each.op === "abandon") {
      entries = abandoned(entries, "gone");

      // What was on its way is settled as failed, and what was queued carries on
      expect(entries.some((entry) => entry.status === "sending")).toEqual(
        false,
      );

      for (const scope of both) {
        const waiting = before.some(
          (entry) => entry.scope === scope && entry.status === "queued",
        );

        expect(next(entries, scope) !== undefined).toEqual(waiting);
      }
    } else {
      transcript[each.scope].push(each.text);
    }

    // Only an edit or a cancel takes a message out that has not been seen
    const taken = before.filter(
      (was) => !entries.some((now) => now.key === was.key),
    );

    expect(
      taken.length === 0 || each.op === "edit" || each.op === "cancel",
    ).toEqual(true);

    const afterOp = entries;

    for (const scope of both) {
      entries = settle(entries, scope, transcript[scope], 0);
    }

    // And only a sent one goes by itself
    for (const was of afterOp.filter(
      (it) => !entries.some((now) => now.key === it.key),
    ))
      expect(was.status).toEqual("sent");

    for (const scope of both) {
      const mine = entries.filter((entry) => entry.scope === scope);

      expect(
        mine.filter((entry) => entry.status === "sending").length,
      ).toBeLessThanOrEqual(1);

      // A failed message never holds the ones behind it: with none on its way, the queue always has a next
      if (
        mine.some((entry) => entry.status === "queued") &&
        !mine.some((entry) => entry.status === "sending")
      )
        expect(next(entries, scope)?.status).toEqual("queued");
    }
  }

  return entries;
};

propTest(
  "the outbox loses nothing unseen, sends in order and one at a time per coordinator",
  property(ops, (all) => {
    run(all);
  }),
);

propTest(
  "a message restored as failed after a reload never holds back one written after it",
  property(
    gen.tuple(gen.int(1, 4), gen.constantFrom("a" as const, "b" as const)),
    ([restored, scope]) => {
      const stored = Array.from({ length: restored }, (_, index) => ({
        key: `old${index}`,
        scope,
        text: "x",
        at: index,
        seen: 0,
        status: "failed",
      }));

      const back = decode(JSON.parse(JSON.stringify(stored)));

      const entries = enqueue(back, {
        key: "new",
        scope,
        text: "y",
        at: 99,
        users: [],
      });

      expect(next(entries, scope)?.key).toEqual("new");

      const sending = mark(entries, "new", "sending");

      // One on its way still goes alone; once it is settled, the failed ones keep their Retry
      expect(next(sending, scope)).toBeUndefined();
      expect(next(abandoned(sending, "gone"), scope)).toBeUndefined();
      expect(
        abandoned(sending, "gone").filter((each) => each.status === "failed")
          .length,
      ).toEqual(restored + 1);
    },
  ),
);

propTest(
  "what the outbox holds comes back unsent after a reload, and what was sent does not",
  property(ops, (all) => {
    const entries = run(all);
    const back = decode(JSON.parse(JSON.stringify(encode(entries))));
    const unseen = entries.filter((each) => each.status !== "sent");

    expect(back.map((each) => each.key)).toEqual(
      unseen.map((each) => each.key),
    );
    expect(back.map((each) => each.text)).toEqual(
      unseen.map((each) => each.text),
    );

    for (const each of back) expect(each.status).toEqual("failed");

    expect(decode("nonsense")).toEqual([]);
  }),
);

propTest(
  "a sent message is done with once the transcript shows it, or after the grace",
  property(
    gen.tuple(gen.int(0, 3), gen.int(0, 3), gen.bool()),
    ([already, landed, late]) => {
      const users = Array.from({ length: already }, () => "x");

      const entries = mark(
        enqueue([], { key: "k", scope: "a", text: "x", at: 0, users }),
        "k",
        "sent",
      );

      const shown = settle(
        entries,
        "a",
        [...users, ...Array.from({ length: landed }, () => "x")],
        late ? sentGrace : 1,
      );

      expect(shown.length).toEqual(landed === 0 && !late ? 1 : 0);

      // Another coordinator's transcript can't show it, so only the time ends it
      expect(settle(entries, "b", ["x", "x", "x", "x"], 1).length).toEqual(1);
    },
  ),
);

propTest(
  "a command whose text expands is done with once the transcript has the message it made",
  property(
    gen.tuple(gen.int(0, 3), gen.constantFrom("", "abc", "a b")),
    ([already, args]) => {
      const text = `/review ${args}`;
      const users = Array.from({ length: already }, () => "earlier");

      const waiting = mark(
        enqueue([], { key: "k", scope: "a", text, at: 0, users }),
        "k",
        "sending",
      );

      const ran = commanded(waiting, "k", "msg_made");
      const expanded = [...users, "Review the changes, then say what's wrong."];

      // Its words never match, so only its id ends it before the grace
      expect(settle(ran, "a", expanded, 1, ["msg_other"]).length).toEqual(1);
      expect(
        settle(ran, "a", expanded, 1, ["msg_other", "msg_made"]).length,
      ).toEqual(0);
      expect(settle(ran, "b", expanded, 1, ["msg_made"]).length).toEqual(1);
      expect(settle(ran, "a", expanded, sentGrace).length).toEqual(0);

      // One that made no message has nothing to wait for
      expect(commanded(waiting, "k", undefined)).toEqual([]);
    },
  ),
);

propTest(
  "a command and its skills stay with a message through failing, retrying and a reload",
  property(
    gen.tuple(
      gen.constantFrom("", "/review a b", "look at this"),
      gen.constantFrom(true, false),
      gen.int(0, 2),
    ),
    ([text, asCommand, chosen]) => {
      const command =
        asCommand && text.startsWith("/")
          ? { name: "review", text: "a b" }
          : undefined;

      const skills = ["one", "two"]
        .slice(0, chosen)
        .map((id) => ({ id, name: id }));

      const added = enqueue([], {
        key: "k",
        scope: "a",
        text,
        at: 0,
        users: [],
        command,
        skills,
        files: [{ name: "f", bytes: 1 }],
      });

      const kept = {
        command,
        skills: chosen === 0 ? undefined : skills,
      };

      const carried = (entries: ReadonlyArray<Entry>) =>
        entries.map((each) => ({
          command: each.command,
          skills: each.skills,
        }));

      const failed = mark(mark(added, "k", "sending"), "k", "failed", "no");

      expect(carried(failed)).toEqual([kept]);
      expect(carried(retried(failed, "k"))).toEqual([kept]);
      expect(carried(abandoned(mark(added, "k", "sending"), "gone"))).toEqual([
        kept,
      ]);

      // Only a message that was nothing but files has nothing left to keep
      const reloaded = decode(encode(failed));

      expect(carried(reloaded)).toEqual(
        text === "" && chosen === 0 ? [] : [kept],
      );
    },
  ),
);

test("a message kept before commands and skills still comes back", () => {
  const stored = {
    key: "k",
    scope: "a",
    text: "hi",
    at: 0,
    seen: 0,
    status: "failed",
  };

  expect(decode([stored]).map((each) => each.text)).toEqual(["hi"]);
});

const offered: Catalog = {
  commands: [{ name: "review" }, { name: "docs:search", server: "docs" }],
  skills: [],
  agents: [],
  references: [],
  actions: ["fresh"],
};

test("a leading /name is a command, one of Upkeep's own, or only words", () => {
  expect(readSlash("/review  a\nb ", offered)).toEqual({
    kind: "command",
    name: "review",
    text: "a\nb",
  });
  expect(readSlash("/docs:search lamps", offered)).toEqual({
    kind: "command",
    name: "docs:search",
    text: "lamps",
  });
  // Upkeep's own whether or not this chat can do it now, so it can say why
  expect(readSlash("/compact", offered)).toEqual({
    kind: "upkeep",
    action: "compact",
    text: "",
  });
  expect(readSlash("/rename Porch light", offered)).toEqual({
    kind: "upkeep",
    action: "rename",
    text: "Porch light",
  });

  for (const words of ["/home/aidan/x is broken", "/reviews", "a /review", "/"])
    expect(readSlash(words, offered)).toEqual({ kind: "text" });

  expect(readSlash("/review", undefined)).toEqual({ kind: "text" });
});

propTest(
  "a message is done with once the transcript has its key as an id, whatever the words",
  property(gen.tuple(gen.int(0, 2 ** 31), gen.int(1, 1000)), ([at, later]) => {
    const uuid = "3f2b8c1a-9d4e-4f7a-8b6c-5e1d2a9f0c34";
    const key = messageId(at, uuid);

    const entries = mark(
      enqueue([], { key, scope: "a", text: "hi", at: 0, users: [] }),
      key,
      "sent",
    );

    expect(settle(entries, "a", ["hi there"], 1, [key])).toEqual([]);
    expect(settle(entries, "a", ["hi there"], 1, [])).toEqual([...entries]);

    // Shaped as OpenCode's own ids, a later one sorting after
    expect(key).toMatch(/^msg_[0-9a-f]{26}$/);
    expect(messageId(at + later, uuid) > key).toEqual(true);
  }),
);

propTest(
  "the clock reads in seconds, minutes and hours",
  property(gen.int(0, 400_000_000), (ms) => {
    expect(clock(ms)).toMatch(/^(\d+s|\d+m \d\ds|\d+h \d\dm)$/);
  }),
);

propTest(
  "the keyboard's inset is only what the keyboard covers, never from a pinch zoom",
  property(
    gen.tuple(
      gen.int(300, 1000),
      gen.int(0, 700),
      gen.int(0, 100),
      gen.constantFrom(1, 2),
    ),
    ([inner, height, offsetTop, scale]) => {
      const inset = keyboardInset(inner, { height, offsetTop, scale });

      expect(inset).toBeGreaterThanOrEqual(0);

      if (scale !== 1) expect(inset).toEqual(0);

      if (inset > 0) expect(inset).toEqual(inner - height - offsetTop);
    },
  ),
);

propTest(
  "a phone's keyboard is up when it takes much of the screen, not for a pinch zoom",
  property(
    gen.tuple(gen.int(300, 1000), gen.int(40, 100), gen.int(1, 3)),
    ([screen, percent, scale]) => {
      // What's left to see, zoomed in by `scale`, is `percent` of the screen
      const up = keyboardUp(screen, {
        height: (screen * percent) / 100 / scale,
        scale,
      });

      if (percent <= 60) expect(up).toEqual(true);

      if (percent >= 70) expect(up).toEqual(false);
    },
  ),
);
