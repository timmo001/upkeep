/**
 * The standard status rows, one kind each: the session (running or not, for
 * how long and how full), the model (and that it is down its list), the
 * version (installed against the release, the release alone, or Upkeep's
 * build per machine), CI on main, and what's running.
 */
import { expect, test } from "bun:test";
import type { Tile } from "@upkeep/api/coordinators/Schema";
import { Profile } from "@upkeep/api/sessions/Schema";
import { DateTime, Match } from "effect";
import {
  buildRow,
  ciRow,
  modelRow,
  runningRow,
  sessionRow,
  type SessionFacts,
  versionRow,
} from "./status-tiles.ts";

const now = DateTime.makeUnsafe("2026-12-18T14:00:00.000Z");

const ago = (minutes: number) => DateTime.subtract(now, { minutes });

const opus = Profile.make("github-copilot/claude-opus-5.5#high");

const gpt = Profile.make("openai/gpt-6");

const session = (more: Partial<SessionFacts> = {}): SessionFacts => ({
  state: "running",
  startedAt: ago(90),
  profile: opus,
  ...more,
});

const said = (row: Tile | undefined) =>
  row === undefined ? undefined : [row.value, row.state];

test("the session row says its state, how long and how full, and how long it has not run", () => {
  expect(
    said(sessionRow(session({ stateSince: ago(4), contextPct: 42 }), now)),
  ).toEqual(["running for 4m, 42% of context", "ok"]);
  expect(said(sessionRow(session({ stateSince: ago(0) }), now))).toEqual([
    "running",
    "ok",
  ]);
  expect(said(sessionRow(session({ state: "waiting" }), now))).toEqual([
    "waiting for 1h",
    "warn",
  ]);
  expect(
    said(sessionRow(session({ state: "ended", endedAt: ago(180) }), now)),
  ).toEqual(["not running for 3h", "off"]);
  expect(said(sessionRow(undefined, now))).toEqual(["not running", "off"]);
  expect(
    said(
      sessionRow(session({ state: "ended", endedAt: ago(180) }), now, ago(180)),
    ),
  ).toEqual(["sleeping for 3h", "off"]);
});

test("the model row names the model it is on, or would start on, and says when that is down its list", () => {
  const models = [opus, gpt];
  const none = new Set<string>();
  const limited = new Set(["github-copilot/claude-opus-5.5"]);

  const row = (
    found: SessionFacts | undefined,
    cooled: ReadonlySet<string> = none,
  ) => said(modelRow({ session: found, models, cooled, now }));

  expect(row(session({ models: [opus, gpt], position: 0 }))).toEqual([
    "claude-opus-5.5 high",
    "ok",
  ]);
  expect(
    row(session({ profile: gpt, models: [opus, gpt], position: 1 }), limited),
  ).toEqual(["gpt-6, down its list (usage limit)", "warn"]);
  expect(
    row(
      session({
        profile: gpt,
        models: [opus, gpt],
        position: 1,
        moved: { from: opus, to: gpt, reason: "provider", at: ago(5) },
      }),
    ),
  ).toEqual(["gpt-6, down its list (provider error)", "warn"]);
  expect(row(undefined)).toEqual(["claude-opus-5.5 high", "off"]);
  expect(row(session({ profile: Profile.make("unknown/unknown") }))).toEqual([
    "unknown",
    "off",
  ]);
  expect(row(session({ state: "ended" }), limited)).toEqual([
    "gpt-6, down its list (usage limit)",
    "warn",
  ]);
  expect(row(undefined, new Set([...limited, "openai/gpt-6"]))).toEqual([
    "every model at its limit",
    "warn",
  ]);
});

test("the version row sets what's installed against the release, or names the release alone", () => {
  const row = (
    installs: boolean,
    installed:
      { version: string; latest?: string; behind?: boolean } | undefined,
    latest: string | undefined,
  ) => said(versionRow({ installs, installed, latest, now }));

  expect(row(true, { version: "0.7.49" }, "v0.7.49")).toEqual([
    "0.7.49, up to date",
    "ok",
  ]);
  expect(row(true, { version: "5.33.1.r8082.g455c809-1" }, "5.34.0")).toEqual([
    "5.33.1.r8082, 5.34.0 is out",
    "warn",
  ]);
  expect(row(true, { version: "5.34.0.r12.gabc1234-1" }, "5.34.0")).toEqual([
    "5.34.0.r12, up to date",
    "ok",
  ]);
  expect(
    row(
      true,
      { version: "2026.12.2", latest: "2026.12.3", behind: true },
      undefined,
    ),
  ).toEqual(["2026.12.2, 2026.12.3 is out", "warn"]);
  expect(row(false, undefined, "0.95.0")).toEqual(["0.95.0 released", "off"]);
  expect(row(true, undefined, "0.7.49")).toEqual([
    "0.7.49 released, installed unknown",
    "off",
  ]);
  expect(row(true, { version: "0.7.49" }, undefined)).toEqual([
    "0.7.49, latest unknown",
    "off",
  ]);
  expect(row(false, undefined, undefined)).toBeUndefined();
});

test("Upkeep's version is the server's build", () => {
  const row = buildRow("0.0.0.r1860.gd23b569", now);

  expect([row.label, row.value, row.state]).toEqual([
    "Server build",
    "r1860",
    "ok",
  ]);
});

test("CI on main fails on any workflow's latest run failing, passes when all pass, and is left out with no run seen", () => {
  const run = (workflow: string, conclusion: string) => ({
    event: "workflow_run",
    action: "completed",
    defaultBranch: true,
    workflow,
    conclusion,
  });

  expect(
    said(ciRow([run("CI", "failure"), run("CI", "success")], now)),
  ).toEqual(["failing: CI", "warn"]);
  expect(
    said(ciRow([run("CI", "success"), run("CI", "failure")], now)),
  ).toEqual(["passing", "ok"]);
  expect(
    said(
      ciRow(
        [
          run("npm in /docs for vite - Update #123", "failure"),
          run("Graph Update: go_modules in /. #1801793414", "failure"),
          run("CI", "success"),
        ],
        now,
      ),
    ),
  ).toEqual(["passing", "ok"]);
  expect(ciRow([], now)).toBeUndefined();
});

test("the running row counts workers at work and runs, adds what's marked running, and keeps idle workers apart", () => {
  const sweep: Tile = {
    label: "Sweep",
    value: "pushes held",
    state: "warn",
    ttl: 60,
    setAt: now,
    by: "coordinator",
    kind: "running",
  };

  const row = (
    states: ReadonlyArray<"running" | "waiting" | "idle" | "queued" | "given">,
    runs = 0,
    marked: ReadonlyArray<Tile> = [],
  ) =>
    said(
      runningRow({
        workers: states.map((state) =>
          Match.value(state).pipe(
            Match.when("queued", () => ({
              state: "waiting" as const,
              queued: true,
            })),
            // Given a machine, which is making it
            Match.when("given", () => ({
              state: "starting" as const,
              queued: true,
            })),
            Match.orElse((state) => ({ state })),
          ),
        ),
        runs,
        marked,
        now,
      }),
    );

  expect(row([])).toEqual(["nothing", "off"]);
  expect(row(["running", "waiting", "idle"], 1)).toEqual([
    "2 workers, 1 run, 1 idle worker",
    "ok",
  ]);
  expect(row(["idle", "idle"])).toEqual(["nothing, 2 idle workers", "off"]);
  expect(row([], 0, [sweep])).toEqual(["Sweep: pushes held", "warn"]);
  // A waiting start is on no machine yet, so it isn't a worker at work
  expect(row(["queued"])).toEqual(["nothing, 1 waiting for a machine", "off"]);
  // One that has been given its machine is
  expect(row(["given"])).toEqual(["1 worker", "ok"]);
  expect(row(["running", "waiting", "idle", "queued"])).toEqual([
    "2 workers, 1 idle worker, 1 waiting for a machine",
    "ok",
  ]);
});
