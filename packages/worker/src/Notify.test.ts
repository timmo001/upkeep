/**
 * Which items are new to tell you about, the command run for each, and which
 * kinds are told and how long each stays before it closes itself.
 */
import { expect, test } from "bun:test";
import { Domain } from "@upkeep/api";
import { ConfigProvider, Effect } from "effect";
import {
  dashboardOf,
  expired,
  fill,
  fillAsk,
  fresh,
  fromAttention,
  fromInbox,
  fromStatus,
  fromTasks,
  rulesOf,
  shepherdActions,
  withExpiry,
} from "./Notify";

test("notify-send closes itself after the kind's time, and other commands get it as a placeholder", () => {
  expect(withExpiry(["notify-send", "-a", "Upkeep", "{title}"], 15)).toEqual([
    "notify-send",
    "--expire-time=900000",
    "-a",
    "Upkeep",
    "{title}",
  ]);
  expect(
    withExpiry(["/usr/bin/notify-send", "--expire-time=5000", "x"], 15),
  ).toEqual(["/usr/bin/notify-send", "--expire-time=5000", "x"]);
  expect(withExpiry(["notify-send", "-t", "{expire}", "x"], 240)).toEqual([
    "notify-send",
    "-t",
    "14400000",
    "x",
  ]);
  expect(withExpiry(["ha-notify", "--timeout={expireSeconds}"], 60)).toEqual([
    "ha-notify",
    "--timeout=3600",
  ]);
});

test("a question that stayed up its whole time closed itself, one closed sooner was closed by you", () => {
  expect(expired(0, 15 * 60_000, 15)).toBe(true);
  expect(expired(0, 15 * 60_000 - 2_000, 15)).toBe(true);
  expect(expired(0, 60_000, 15)).toBe(false);
});

test("by default only prompts and questions with buttons are told on the desktop", () => {
  const rules = rulesOf({ command: ["notify-send"] });

  expect(
    Domain.NotificationCategory.literals.filter((kind) => rules[kind].on),
  ).toEqual(["runningTasks", "prompts", "questions"]);
  expect(rules.prompts.closeMinutes).toBe(240);
  expect(rules.inboxMessages).toEqual({ on: false, closeMinutes: 15 });
});

test("the dashboard resolves from settings, notify, the dashboard variable, then the server", async () => {
  const resolve = (
    settings: Parameters<typeof dashboardOf>[0],
    env: Record<string, string>,
  ) =>
    Effect.runPromise(
      dashboardOf(settings).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
      ),
    );

  const server = { UPKEEP_SERVER: "http://127.0.0.1:7272" };
  const both = { ...server, UPKEEP_DASHBOARD_URL: "https://env.example.com" };

  const notify = {
    command: ["notify-send"],
    dashboard: "https://notify.example.com",
  };

  expect(await resolve({}, server)).toBe("http://127.0.0.1:7272");
  expect(await resolve({}, both)).toBe("https://env.example.com");
  expect(await resolve({ notify }, both)).toBe("https://notify.example.com");
  expect(
    await resolve({ notify, dashboard: "https://upkeep.example.com" }, both),
  ).toBe("https://upkeep.example.com");
});

test("an Inbox thread waiting on you links to its thread page and repeats on a new message", () => {
  const thread = {
    pairing: "ibx_1",
    thread: "msg 1",
    subject: "Pick one",
    project: null,
    preview: null,
    lastAt: 5,
  };

  const [first] = fromInbox([thread]);
  const [later] = fromInbox([{ ...thread, lastAt: 6 }]);

  expect(first?.title).toBe("Inbox needs you: Pick one");
  expect(first?.path).toBe("threads/msg%201");
  expect(first?.key).not.toBe(later?.key);
});

test("a question's {actions} becomes the action arguments for each button", () => {
  expect(
    fillAsk(
      {
        command: ["notify-send", "--wait", "{actions}", "{title}", "{body}"],
        action: ["--action={key}={label}"],
      },
      { title: "Shepherd: a/b#1", body: "Pick one", path: "shepherd" },
      shepherdActions.slice(-2),
      "https://upkeep.example/",
    ),
  ).toEqual([
    "notify-send",
    "--wait",
    "--action=strict=Strict",
    "--action=remove=Remove",
    "Shepherd: a/b#1",
    "Pick one",
  ]);
});

const parked = fromStatus({
  kind: "needs",
  title: "Drift is parked",
  path: "jobs/drift",
  at: 1,
});

const change = fromStatus({
  kind: "skill-change",
  title: "Skill change waiting: herdr",
  path: "skills",
  at: 2,
});

test("only items not seen before are new", () => {
  const seen = new Set([parked.key]);

  expect(fresh(seen, [parked, change])).toEqual([change]);
  expect(fresh(new Set(), [])).toEqual([]);
});

test("the command gets the item's title and its dashboard page", () => {
  expect(
    fill(
      ["notify-send", "-a", "Upkeep", "{title}", "Open {url}"],
      parked,
      "http://homeassistant.local:7272/",
    ),
  ).toEqual([
    "notify-send",
    "-a",
    "Upkeep",
    "Drift is parked",
    "Open http://homeassistant.local:7272/jobs/drift",
  ]);
});

const item = (
  url: string,
  fields: Partial<Domain.AttentionItem>,
): Domain.AttentionItem => ({
  url,
  kind: "pull",
  repo: "octo/app",
  number: 7,
  title: "Fix the thing",
  author: "someone",
  yours: false,
  work: false,
  crossover: false,
  priority: null,
  workspace: null,
  github: null,
  youActedLast: false,
  involved: true,
  activityAt: 1,
  updatedAt: 1,
  signals: [{ kind: "review-requested", detail: null }],
  labels: [],
  notification: null,
  fingerprint: url,
  section: "needs-you",
  firstSeen: 1,
  changedAt: 1,
  hidden: false,
  hiddenForever: false,
  note: null,
  area: { id: "repo:octo/app", name: "app" },
  stack: false,
  ...fields,
});

const page = (
  items: ReadonlyArray<Domain.AttentionItem>,
  workTime: boolean | null,
): Domain.Attention => ({
  items,
  comments: [],
  rules: [],
  changes: [],
  releases: [],
  since: null,
  collectedAt: null,
  refreshAt: null,
  workTime,
  staleDays: 14,
});

test("Attention tells its Needs you items, and work ones only in work time", () => {
  const review = item("https://github.com/octo/app/pull/7", {});
  const work = item("https://github.com/work/app/pull/1", { work: true });

  const waiting = item("https://github.com/octo/app/pull/8", {
    section: "waiting",
  });

  const hidden = item("https://github.com/octo/app/pull/9", { hidden: true });

  const resting = fromAttention(page([review, work, waiting, hidden], false));

  expect(resting.seen).toEqual([
    "attention:https://github.com/octo/app/pull/7",
    "attention:https://github.com/work/app/pull/1",
  ]);
  expect(resting.tell).toEqual([
    {
      key: "attention:https://github.com/octo/app/pull/7",
      title: "octo/app#7: Fix the thing (review requested)",
      path: "attention",
      category: "attention",
    },
  ]);

  expect(
    fromAttention(page([review, work], true)).tell.map((told) => told.key),
  ).toEqual([
    "attention:https://github.com/octo/app/pull/7",
    "attention:https://github.com/work/app/pull/1",
  ]);
});

const task = (id: string, fields: Partial<Domain.Task>): Domain.Task => ({
  id,
  title: "Ship release",
  state: "needs-you",
  summary: null,
  links: [],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
  ...fields,
});

test("coordinator tasks tell only needs-you items, linking to their sheet", () => {
  const waiting = task("01TASKA", {
    title: "Deploy server",
    summary: "Waiting on token",
  });

  const plain = task("01TASKB", {
    title: "Check logs",
    summary: "   ",
  });

  const working = task("01TASKC", { state: "working" });
  const done = task("01TASKD", { state: "done", endedAt: 2 });
  const failed = task("01TASKE", { state: "failed", endedAt: 2 });

  const told = fromTasks([waiting, plain, working, done, failed]);

  expect(told).toEqual([
    {
      key: "task:01TASKA",
      title: "Task needs you: Deploy server (Waiting on token)",
      path: "tasks/01TASKA",
      category: "needsYouTasks",
    },
    {
      key: "task:01TASKB",
      title: "Task needs you: Check logs",
      path: "tasks/01TASKB",
      category: "needsYouTasks",
    },
  ]);

  const [first, second] = told;

  if (first === undefined || second === undefined)
    throw new Error("expected two needs-you tasks");

  expect(
    fill(
      ["notify-send", "-a", "Upkeep", "{title}", "{url}"],
      first,
      "https://upkeep.example/",
    ),
  ).toEqual([
    "notify-send",
    "-a",
    "Upkeep",
    "Task needs you: Deploy server (Waiting on token)",
    "https://upkeep.example/tasks/01TASKA",
  ]);

  expect(fresh(new Set(["task:01TASKA"]), told)).toEqual([second]);
});
