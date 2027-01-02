/**
 * Lasting answers to permissions through the real Held layer: General's six
 * limits, one test each, and what a saved answer covers.
 */
import { expect, test } from "bun:test";
import {
  type NewHeld,
  InvalidAnswer,
  lastingScope,
  type TheirReason,
} from "@upkeep/api/held/Schema";
import { calledWith } from "@upkeep/api/held/permission-format";
import { Service } from "@upkeep/api/held/Service";
import { CoordinatorId, MachineId, RepoSlug, SessionId } from "@upkeep/api/ids";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { Effect, Predicate, type Scope, Schema, Struct } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { make as makeStanding } from "./standing.ts";
import { harness, Pieces } from "./testing.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId)("general");
const machine = Schema.decodeUnknownSync(MachineId);
const repoSlug = Schema.decodeUnknownSync(RepoSlug);
const sessionId = Schema.decodeUnknownSync(SessionId);

const session = sessionId("ses_one");
const project = "/home/someone/repos/app";
const app = repoSlug("timmo001/app");
const lib = repoSlug("timmo001/lib");

/** An answer for a while's detail, and what every one of them covers too. */
// The first line sits under the button; a card folds the rest
const forAWhile =
  "Any files, but never to force, delete, overwrite or run something else.\nWhat's always yours still asks.";

const asksToo =
  "An answer that ends also covers `which`, `command -v` and a listed program's `--help` or `--version`.";

const run = <A, E>(
  body: Effect.Effect<
    A,
    E,
    Service | Pieces | SqlClient.SqlClient | Scope.Scope
  >,
  entries: Array<NewEntry> = [],
) =>
  Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(harness(entries)),
      Effect.provide(TestClock.layer()),
    ),
  );

type Asked = Parameters<Service["Service"]["asked"]>[0];

let requests = 0;

/** A shell command asked in the project. */
const shell = (command: string, extra: Partial<Asked> = {}): Asked => ({
  request: `per_${++requests}`,
  session,
  machine: machine("desk"),
  directory: project,
  root: project,
  repository: app,
  pushRepository: app,
  action: "shell",
  resources: [command],
  command,
  workdir: project,
  ...extra,
});

/** A Code Mode tool's call, with its whole input. */
const tool = (
  name: string,
  target: string,
  input: Schema.Json,
  extra: Partial<Asked> = {},
): Asked => {
  const [namespace, short] = name.split(".");

  return {
    ...Struct.omit(shell(""), ["command"]),
    action: `${namespace}.write ${short}${target && ` ${target}`}`,
    resources: [`${namespace}_${short}${target && ` ${target}`}`],
    input,
    ...extra,
  };
};

/** Told to the server, then held as the worker does when nothing covers it. */
const ask = Effect.fnUntraced(function* (
  asked: Asked,
  extra: Partial<NewHeld> = {},
) {
  const held = yield* Service;
  const outcome = yield* held.asked(asked);

  const card = yield* held.hold({
    key: `permission:${asked.session}:${asked.request}`,
    kind: "permission",
    coordinator,
    title: `Allow ${asked.request}`,
    summary: "",
    choices: [],
    about: { session: asked.session },
    ...extra,
  });

  return { standing: outcome.standing, card };
});

const choose = (
  held: Parameters<Service["Service"]["get"]>[0]["held"],
  choice: string,
) =>
  Service.use((service) => service.answer({ held, choice, from: "dashboard" }));

/** Asks, answers with a lasting choice and gives back the saved answer. */
const save = Effect.fnUntraced(function* (asked: Asked, choice: string) {
  const { card } = yield* ask(asked);

  yield* choose(card.id, choice);

  const held = yield* Service;
  const saved = yield* held.standing();
  const found = saved.find((each) => each.held === card.id);

  // Else a test that compares with its id would compare nothing with nothing
  if (found === undefined) return yield* Effect.die(`${choice} saved nothing`);

  return found;
});

/** The standing answer that covers each, if any. */
const covering = (asked: ReadonlyArray<Asked>) =>
  Service.use((held) =>
    Effect.forEach(asked, (each) =>
      held.asked(each).pipe(Effect.map((outcome) => outcome.standing)),
    ),
  );

const ids = (card: { readonly choices: ReadonlyArray<{ id: string }> }) =>
  card.choices.map((choice) => choice.id);

test("limit 1: what's on the list, and what brings Home Assistant down, never gets a lasting answer", async () => {
  const result = await run(
    Effect.gen(function* () {
      const saved = yield* save(shell("mise run check"), "allow-everywhere");

      const listed = yield* ask(shell("mise run check", { required: true }));
      const down = yield* ask(shell("mise run ha:restart"));

      const restart = yield* ask(
        tool("ha-bridge.call_action", "homeassistant.restart", {
          domain: "homeassistant",
          action: "restart",
        }),
      );

      return { saved, listed, down, restart };
    }),
  );

  for (const each of [result.listed, result.down, result.restart]) {
    expect(each.standing).toBeUndefined();
    expect(ids(each.card)).toEqual(["allow-once", "deny"]);
  }
});

test("a card says why it's the user's alone, whatever the worker says", async () => {
  /** What a worker sends, with a reason it has no business giving. */
  const prompt = (asked: Asked): NonNullable<NewHeld["permission"]> => ({
    id: asked.request,
    sentence: "Do it",
    tool: "shell",
    code: "",
    language: "text",
    sessionTitle: "Work",
    machine: "desk",
    action: asked.action,
    resources: asked.resources,
    ...(asked.required === true && { required: true }),
    reason: "listed",
  });

  /** A tool of Home Assistant's server, marked by OpenCode's side. */
  const marked = (action: string) =>
    Struct.assign(tool("home-assistant.tool", "", {}, { required: true }), {
      action,
      resources: ["*"],
      input: { entry_id: "hue:8K2M" },
    });

  const ways: ReadonlyArray<readonly [TheirReason | undefined, Asked]> = [
    [undefined, shell("ha-bridge automation reload")],
    ["listed", shell("mise run check", { required: true })],
    [
      "pull-request",
      tool("gh.pr_create", "timmo001/app", {}, { required: true }),
    ],
    ["pull-request", tool("gh.pr_edit", "timmo001/app", {})],
    ["comment", tool("gh.issue_comment", "timmo001/app", { body: "Hi" })],
    ["comment", shell("gh pr comment 1 --body hi")],
    ["home-assistant", shell("ha-bridge homeassistant restart")],
    [
      "home-assistant",
      tool("ha-bridge.call_action", "homeassistant.restart", {
        action: "homeassistant.restart",
      }),
    ],
    [
      "home-assistant",
      Struct.assign(tool("home-assistant.restart", "", {}), {
        action: "home-assistant_homeassistant__restart",
        resources: ["*"],
      }),
    ],
    [
      "home-assistant",
      shell("curl -X POST http://ha:8123/api/services/homeassistant/restart"),
    ],
    ["machine", shell("sudo reboot")],
    // Only can't be told, or only named for it: a coordinator is asked first
    [undefined, shell("mise run stop")],
    [undefined, shell("ssh $=S $H 'mkdir -p ~/.cache/scratch/desktop'")],
    [undefined, shell("ssh $=S $H 'bash -s' < /tmp/desk.sh")],
    [
      undefined,
      shell(
        "ssh -o BatchMode=yes me@desktop.local 'export XDG_RUNTIME_DIR=/run/user/1000; systemctl --user show hypridle'",
      ),
    ],
    [undefined, shell("uv venv --clear --python 3.14 $tools/ha-2026.12.4")],
    [
      undefined,
      shell("uv pip install --quiet --python $py homeassistant==2026.12.4"),
    ],
    [
      undefined,
      shell("$py scripts/demo/requirements.py frontend template hassio camera"),
    ],
    [
      undefined,
      shell(
        'nice "$B" --screenshot=/tmp/page.png "file://$HOME/notes/ha-home-notes/page/index.html"',
      ),
    ],
    // A test run's folder, and dot's dev servers, aren't Home Assistant
    [
      undefined,
      shell("nice $U bun test src/redact src/homeassistant packages/triage"),
    ],
    [
      undefined,
      Struct.assign(tool("dot.homeassistant_stop", "", {}), {
        action: "dot.write homeassistant_stop",
        resources: ["dot_homeassistant_stop"],
      }),
    ],
    // What plainly goes down stays yours, through SSH too
    ["home-assistant", shell('nice $U /usr/bin/ha core "$VERB"')],
    ["home-assistant", shell('ssh $H /usr/local/bin/ha core "$VERB"')],
    ["home-assistant", shell("ssh $=S $H 'ha core restart'")],
    ["home-assistant", shell("ssh $H 'docker restart homeassistant'")],
    ["stops", shell("cd /config && docker compose down")],
    ["machine", shell("ssh $H 'sudo systemctl poweroff'")],
    // Marked by OpenCode's side: its list, unless what it is says more
    ["listed", marked("home-assistant_diagnostics__get_diagnostics")],
    ["listed", marked("home-assistant_config__reload_config_entry")],
    ["home-assistant", marked("home-assistant_config__delete_config_entry")],
    [
      "home-assistant",
      shell("ha-bridge homeassistant restart", { required: true }),
    ],
    ["machine", shell("sudo reboot", { required: true })],
    ["listed", shell("mise run stop", { required: true })],
    ["comment", shell("gh pr comment 1 --body hi", { required: true })],
  ];

  const reasons = await run(
    Effect.gen(function* () {
      const held = yield* Service;

      const told = yield* Effect.forEach(ways, ([, asked]) =>
        ask(asked, { permission: prompt(asked) }),
      );

      // One never told of, and one whose card asks something else
      const unseen = shell("git status");
      const other = shell("git status");
      yield* held.asked(other);

      const unrecorded = yield* Effect.forEach(
        [unseen, Struct.assign(other, { resources: ["git log"] })],
        (asked) =>
          held.hold({
            key: `permission:${asked.session}:${asked.request}`,
            kind: "permission",
            coordinator,
            title: "Allow it",
            summary: "",
            choices: [],
            about: { session: asked.session },
            permission: prompt(asked),
          }),
      );

      return [...told.map((each) => each.card), ...unrecorded].map(
        (card) => card.permission?.reason,
      );
    }),
  );

  expect(reasons).toEqual([
    ...ways.map(([reason]) => reason),
    "unrecorded",
    "unrecorded",
  ]);
});

test("limit 2: only the user's own answer is saved", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const { card } = yield* ask(shell("git status"));
      const by = { session, name: "Lead" };

      const refused = yield* Effect.forEach(
        [
          { from: "session" as const, decidedBy: by },
          { from: "session" as const, recordedBy: by },
          { from: "cli" as const },
          { from: "dashboard" as const, decidedBy: by },
        ],
        (who) =>
          Effect.flip(
            held.answer({ held: card.id, choice: "allow-project", ...who }),
          ),
      );

      return { refused, saved: yield* held.standing() };
    }),
  );

  expect(result.refused.map((each) => each._tag)).toEqual(
    Array(4).fill("InvalidAnswer"),
  );
  expect(result.refused[0]).toBeInstanceOf(InvalidAnswer);
  expect(result.saved).toEqual([]);
});

test("limit 3: always is that kind in the project, only is the exact command, wider ones come below Deny", async () => {
  const { card } = await run(
    ask(
      shell("git push origin main", { workRepos: [app, lib], tracked: true }),
    ),
  );

  expect(card.choices.map((choice) => [choice.id, choice.label])).toEqual([
    ["allow-once", "Allow once"],
    ["allow-project", "Always allow `git push` in timmo001/app"],
    ["allow-exact", "Always allow only `git push origin main` in timmo001/app"],
    ["allow-work", "Always allow `git push` in timmo001/app and timmo001/lib"],
    ["allow-agent", "Allow every `git push` from this agent until it ends"],
    ["deny", "Deny"],
    ["allow-owner", "Always allow `git push` in all timmo001 repositories"],
    ["allow-everywhere", "Always allow `git push` everywhere"],
  ]);
  // A detail says only what its label doesn't
  expect(card.choices.map((choice) => choice.detail)).toEqual([
    undefined,
    undefined,
    "Only these exact words, from the same folder.",
    undefined,
    `${forAWhile} Pushes only to your own repository, or one Upkeep tracks or the work names. ${asksToo}`,
    undefined,
    undefined,
    "Also asks Machines to put it in every agent's rules.",
  ]);

  const chained = await run(ask(shell("cd src && git status && echo done")));
  const also = "Also covers `cd` and `echo` beside it.";

  expect(
    chained.card.choices.map((choice) => [choice.id, choice.detail]),
  ).toEqual([
    ["allow-once", undefined],
    ["allow-project", also],
    ["allow-exact", "Only these exact words, from the same folder."],
    ["allow-agent", `${forAWhile} ${also} ${asksToo}`],
    ["deny", undefined],
    ["allow-owner", also],
    [
      "allow-everywhere",
      `${also} Also asks Machines to put it in every agent's rules.`,
    ],
  ]);

  // The Inbox's card says once how far a lasting answer goes, and only when it has one
  const inbox = (asked: Asked, extra: Partial<NewHeld> = {}) =>
    run(
      Effect.gen(function* () {
        const { card } = yield* ask(asked, extra);
        const held = yield* Service;

        return (yield* held.inboxPayload({ held: card.id })).body;
      }),
    );

  const permission = {
    id: "per_card",
    sentence: "Run `git push`",
    tool: "shell",
    code: "git push origin main",
    language: "bash",
    sessionTitle: "Worker",
    machine: "desk",
  };

  const said = `Stakes: ${lastingScope}\n`;
  const outside = () => Struct.omit(shell("make all"), ["repository", "root"]);

  // Tracked, so the push has its answer for a while and no line saying why not
  const push = shell("git push origin main", { tracked: true });

  expect(await inbox(push, { permission })).toContain(
    `Stopped: Worker is waiting on this permission\n${said}\n- [ ] Allow once\n`,
  );
  // A request the worker read no context for
  expect(await inbox(push)).toContain(`${said}\n- [ ] Allow once\n`);

  for (const extra of [{ permission }, {}]) {
    const once = await inbox(outside(), extra);

    // A folder's answer is for one machine, so nothing says every machine
    expect(once).toContain(
      "- [ ] Allow once\n- [ ] Always allow only `make all` in this folder",
    );
    expect(once).not.toContain("Stakes:");
  }
});

test("limit 4: each saved answer says what it covers, when it was given and last used, and removed it answers no longer", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const saved = yield* save(shell("git status"), "allow-project");

      yield* TestClock.adjust("1 hour");

      const [before] = yield* covering([shell("git status -s")]);
      const [used] = yield* held.standing();

      yield* held.removeStanding({ standing: saved?.id ?? "" });

      const [after] = yield* covering([shell("git status")]);

      return { saved, before, used, after, left: yield* held.standing() };
    }),
  );

  expect(result.saved?.label).toBe("Always allow `git status` in timmo001/app");
  expect(result.saved?.kinds).toEqual(["shell git status"]);
  expect(result.saved?.used).toBeUndefined();
  expect(result.before).toBe(result.saved?.id);
  expect(
    (result.used?.used?.epochMilliseconds ?? 0) -
      (result.used?.at.epochMilliseconds ?? 0),
  ).toBe(3_600_000);
  expect(result.after).toBeUndefined();
  expect(result.left).toEqual([]);
});

test("limit 5: the record says each time a saved answer let something through", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const saved = yield* save(shell("git status"), "allow-project");
      const later = [shell("git status"), shell("git status -s")];

      for (const each of later) {
        yield* held.asked(each);
        yield* held.settled({
          session: each.session,
          request: each.request,
          reply: "once",
        });
      }

      const records = yield* held.records({});

      return {
        saved,
        lines: records.filter((line) => line.standing !== undefined),
      };
    }),
  );

  expect(result.lines.map((line) => [line.answeredBy, line.standing])).toEqual(
    Array(2).fill(["rule", result.saved?.id]),
  );
});

test("a saved answer says what its label leaves out, in the card's words, and a command of several lines how much more there is", async () => {
  const result = await run(
    Effect.gen(function* () {
      return {
        beside: yield* save(shell("git status && echo done"), "allow-project"),
        alone: yield* save(shell("git diff"), "allow-project"),
        lines: yield* save(shell('echo "a"\n\necho "b"'), "allow-exact"),
      };
    }),
  );

  expect(result.beside?.detail).toBe("Also covers `echo` beside it.");
  expect(result.alone?.detail).toBeUndefined();
  expect(result.lines?.detail).toBe(
    "Only these exact words, from the same folder.",
  );
  expect(result.lines?.label).toBe(
    'Always allow only `echo "a"` (and 2 more lines) in timmo001/app',
  );
  expect(result.lines?.shown).toBe('echo "a"\n\necho "b"');
});

test("an exact answer covers that command from that folder, and nothing longer or wider", async () => {
  const result = await run(
    Effect.gen(function* () {
      const saved = yield* save(shell("git add src/*.ts"), "allow-exact");

      return {
        saved,
        same: yield* covering([shell("git add src/*.ts")]),
        others: yield* covering([
          shell("git add src/a.ts"),
          shell("git add src/?.ts"),
          shell("git add src/*.ts docs"),
          shell("git add src/*.ts && git push"),
          shell("git add src/*.ts", { workdir: `${project}/packages` }),
        ]),
      };
    }),
  );

  expect(result.same).toEqual([result.saved?.id]);
  expect(result.others).toEqual(Array(5).fill(undefined));
});

/** Saves the first as an exact answer and says whether it covers the second. */
const reaches = (saved: Asked, asked: Asked) =>
  run(
    Effect.gen(function* () {
      yield* save(saved, "allow-exact");

      const [found] = yield* covering([asked]);

      return found !== undefined;
    }),
  );

const clone = "/srv/clones/app";

const inClone = (command: string) =>
  shell(command, { directory: clone, root: clone, workdir: clone });

test("the project's folder compares as no word a command or input can say", async () => {
  const api = (path: string, extra: Partial<Asked> = {}) =>
    tool("gh.api", "DELETE files", { path }, extra);

  const there = (path: string) =>
    api(path, { directory: clone, root: clone, workdir: clone });

  const covered = [
    await reaches(api("."), api(project)),
    // A path only is the project's when it starts and ends there
    await reaches(api(`/backup${project}`), there(`/backup${clone}`)),
    await reaches(api(`${project}~`), there(`${clone}~`)),
    await reaches(api(`${project}/dist`), there(`${clone}/dist`)),
    // A shell command is compared as it was written
    await reaches(shell("ls -a ."), shell(`ls -a ${project}`)),
  ];

  expect(covered).toEqual([false, false, false, true, false]);

  const { card } = await run(ask(api("\0project\0")));

  expect(ids(card)).not.toContain("allow-exact");
});

test("an exact answer is for one place in the repository", async () => {
  const sub = `${project}/dist`;

  const from = (command: string, extra: Partial<Asked> = {}) =>
    shell(command, { directory: sub, workdir: sub, ...extra });

  // A call naming one repository reads its files from the checkout it's in
  const release = (extra: Partial<Asked> = {}) =>
    tool("gh.release_upload", "v1", { repo: lib, files: ["a.zip"] }, extra);

  const covered = [
    await reaches(from("chmod -R 700 ."), shell("chmod -R 700 .")),
    await reaches(
      from(`chmod -R 700 ${sub}`),
      shell(`chmod -R 700 ${project}`),
    ),
    // The same folder of another clone is the same place
    await reaches(
      from("chmod -R 700 ."),
      shell("chmod -R 700 .", {
        directory: `${clone}/dist`,
        root: clone,
        workdir: `${clone}/dist`,
      }),
    ),
    // A folder given from the session's own
    await reaches(
      shell("ls", { workdir: "dist" }),
      from("ls", { workdir: "dist" }),
    ),
    // Outside a checkout, or from an older worker, only the very same folder
    await reaches(
      Struct.omit(shell("chmod -R 700 ."), ["root"]),
      Struct.omit(inClone("chmod -R 700 ."), ["root"]),
    ),
    await reaches(release(), release({ repository: lib })),
  ];

  expect(covered).toEqual([false, false, true, false, false, false]);
});

test("an answer never covers a request with no kinds at all", async () => {
  const found = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* save(shell("git status"), "allow-project");

      return yield* makeStanding(sql, {
        append: () => Effect.die("Every row here can be read"),
      }).find({
        action: "shell",
        repository: app,
        workRepos: [],
        kinds: [],
      });
    }),
  );

  expect(found).toBeUndefined();
});

test("a kind covers a compound command only when every part is covered", async () => {
  const result = await run(
    Effect.gen(function* () {
      const saved = yield* save(shell("git status"), "allow-project");

      return {
        saved,
        covered: yield* covering([shell("git status && git status -s")]),
        not: yield* covering([shell("git status && git push origin main")]),
      };
    }),
  );

  expect(result.covered).toEqual([result.saved?.id]);
  expect(result.not).toEqual([undefined]);
});

test("a project's answer reaches its worktrees, other clones and machines, and no other repository or scratch folder", async () => {
  const at = (directory: string, extra: Partial<Asked> = {}) =>
    shell("git status", {
      directory,
      root: directory,
      workdir: directory,
      ...extra,
    });

  const result = await run(
    Effect.gen(function* () {
      const kind = yield* save(shell("git status"), "allow-project");

      const reached = yield* covering([
        at("/home/someone/repos/app-worktrees/fix"),
        at("/srv/clones/app"),
        shell("git status", { machine: machine("rack") }),
      ]);

      const others = yield* covering([
        at("/home/someone/repos/lib", { repository: lib }),
        Struct.omit(at("/tmp/scratch"), ["repository"]),
      ]);

      const exact = yield* save(shell("mise run check"), "allow-exact");

      return {
        kind,
        exact,
        reached,
        others,
        elsewhere: yield* covering([
          shell("mise run check", {
            directory: "/srv/clones/app",
            root: "/srv/clones/app",
            workdir: "/srv/clones/app",
          }),
        ]),
      };
    }),
  );

  expect(result.reached).toEqual(Array(3).fill(result.kind?.id));
  expect(result.others).toEqual([undefined, undefined]);
  expect(result.elsewhere).toEqual([result.exact?.id]);
});

test("one press answers every other open request it covers, and says so on each", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;

      const pressed = yield* ask(tool("gh.pr_close", "5", { number: 5 }));
      const other = yield* ask(tool("gh.pr_close", "6", { number: 6 }));

      const uncovered = yield* ask(
        tool("gh.pr_close", "7", { number: 7, deleteBranch: true }),
      );

      const answered = yield* choose(pressed.card.id, "allow-project");
      const [saved] = yield* held.standing();

      yield* held.settled({
        session,
        request: pressed.card.title.replace("Allow ", ""),
        reply: "once",
      });
      yield* held.settled({
        session,
        request: other.card.title.replace("Allow ", ""),
        reply: "once",
      });

      return {
        saved,
        answered,
        uncovered: uncovered.card,
        other: yield* held.get({ held: other.card.id }),
        left: yield* held.get({ held: uncovered.card.id }),
        records: yield* held.records({}),
      };
    }),
  );

  expect(result.answered.answer?.choice).toBe("allow-once");
  expect(result.answered.answer?.picked).toBe("allow-project");
  expect(result.other.answer?.choice).toBe("allow-once");
  expect(result.other.answer?.standing).toBe(result.saved?.id);
  expect(result.left.state).toBe("open");

  // gh.pr_close deleting its branch has no kind, and closing isn't a tool an
  // answer for a while covers, so only the exact answer
  expect(ids(result.uncovered)).toEqual(["allow-once", "allow-exact", "deny"]);

  expect(
    result.records
      .filter((line) => line.event === "answered")
      .map((line) => line.answeredBy),
  ).toEqual(["user", "rule"]);
});

test("an older card's old answer still works, and saves nothing here", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;

      const { card } = yield* ask(shell("git status"), {
        choices: [
          { id: "allow-once", label: "Allow once" },
          { id: "allow-always", label: "Allow always" },
          { id: "deny", label: "Deny" },
        ],
      });

      return {
        answered: yield* choose(card.id, "allow-always"),
        saved: yield* held.standing(),
      };
    }),
  );

  expect(result.answered.answer?.choice).toBe("allow-always");
  expect(result.saved).toEqual([]);
});

test("two calls to one tool at once: neither input is taken, so nothing lasting is offered or used", async () => {
  const call = (number: number) => ({
    tool: "gh.pr_close",
    status: "running",
    input: { number },
  });

  const called = calledWith(
    {
      id: "per_two",
      action: "gh.write pr_close 5",
      resources: ["gh_pr_close 5"],
      source: { id: "prt_1" },
    },
    [
      {
        id: "msg_1",
        type: "assistant",
        content: [
          {
            type: "tool",
            id: "prt_1",
            name: "execute",
            state: {
              status: "running",
              input: { code: "" },
              metadata: { toolCalls: [call(5), call(6)] },
            },
          },
        ],
      },
    ],
    project,
  );

  expect(called).toEqual({ workdir: project });

  const result = await run(
    Effect.gen(function* () {
      yield* save(tool("gh.pr_close", "5", { number: 5 }), "allow-everywhere");

      return yield* ask(Struct.omit(tool("gh.pr_close", "5", null), ["input"]));
    }),
  );

  expect(result.standing).toBeUndefined();
  expect(ids(result.card)).toEqual(["allow-once", "deny"]);
});

/** A request as a worker tells it when Git says a push could go elsewhere. */
const unread = (asked: Asked): Asked => Struct.omit(asked, ["pushRepository"]);

test("a push lasts only when origin can push nowhere but the repository the label names", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* save(shell("git push origin main"), "allow-everywhere");

      const same = yield* ask(shell("git push origin main"));

      const elsewhere = yield* Effect.forEach(
        [
          unread(shell("git push origin main")),
          shell("git push origin main", { pushRepository: lib }),
          unread(shell("git status && git push")),
          shell("git -C ../other push origin main"),
          shell("cd ../other && git push origin main"),
          unread(tool("git.push_with_lease", "", { remote: "origin" })),
        ],
        (asked) => ask(asked),
      );

      const other = yield* ask(unread(shell("mise run check")));

      return { same, elsewhere, other };
    }),
  );

  expect(result.same.standing).toBeDefined();
  expect(result.elsewhere.map((each) => each.standing)).toEqual(
    result.elsewhere.map(() => undefined),
  );
  expect(result.elsewhere.map((each) => ids(each.card))).toEqual(
    result.elsewhere.map(() => ["allow-once", "deny"]),
  );
  expect(ids(result.other.card)).toContain("allow-exact");
});

/** A reach outside the project folder. */
const reach = (folder: string): Asked => ({
  ...Struct.omit(shell(""), ["command"]),
  action: "external_directory",
  resources: [folder],
});

test("a folder no kind may cover gets no lasting answer at all, and any other says it's access to the folder", async () => {
  const result = await run(
    Effect.gen(function* () {
      const refused = yield* Effect.forEach(
        [
          "/home/someone/.ssh/*",
          "/home/someone/.config/app/*",
          "/home/someone/*",
          "/*",
          "/etc/*",
          "/etc/ssh/keys/*",
          "/proc/1/*",
          "/run/user/1000/*",
        ],
        (folder) => ask(reach(folder)),
      );

      const other = yield* ask(reach("/srv/data/*"));

      return { refused, other };
    }),
  );

  expect(result.refused.map((each) => ids(each.card))).toEqual(
    result.refused.map(() => ["allow-once", "deny"]),
  );
  expect(ids(result.other.card)).toContain("allow-project");
  expect(ids(result.other.card)).not.toContain("allow-exact");
});

test("Settings says what a saved answer covers in the card's own words", async () => {
  const listed = await run(
    Effect.gen(function* () {
      return [
        yield* save(reach("/srv/data/*"), "allow-project"),
        yield* save(on("read", `${project}/.env`), "allow-exact"),
        yield* save(on("webfetch", "https://example.com/a"), "allow-exact"),
        yield* save(shell("git status --short"), "allow-exact"),
      ];
    }),
  );

  expect(listed.map((each) => each?.detail)).toEqual([
    "Access to that folder and all in it, whatever is run there.",
    "Reading that path and no other, from the same folder.",
    "Fetching that address and no other, from the same folder.",
    "Only these exact words, from the same folder.",
  ]);
});

test("writing or moving a note has no kind, as its path can be any repository's notes: only that exact call lasts", async () => {
  const result = await run(
    Effect.gen(function* () {
      const calls = (vault: string) => [
        tool("notes.write", "", {
          path: `/home/someone/notes/${vault}/plan.md`,
          content: "Next",
        }),
        tool("notes.move", "", {
          path: `/home/someone/notes/${vault}/plan.md`,
          to: `/home/someone/notes/${vault}/done.md`,
        }),
      ];

      const own = yield* Effect.forEach(calls("app"), (call) =>
        ask(call).pipe(Effect.map(({ card }) => ids(card))),
      );

      yield* Effect.forEach(calls("app"), (call) => save(call, "allow-exact"));

      return {
        own,
        again: yield* covering(calls("app")),
        another: yield* covering(calls("lib")),
      };
    }),
  );

  expect(result.own).toEqual([
    ["allow-once", "allow-exact", "deny"],
    ["allow-once", "allow-exact", "deny"],
  ]);
  expect(result.again.every((each) => each !== undefined)).toBe(true);
  expect(result.another).toEqual([undefined, undefined]);
});

/** A request whose resource names what it's about, such as a file or an address. */
const on = (
  action: string,
  resource: string,
  more?: { readonly input: Schema.Json },
): Asked => ({
  ...Struct.omit(shell(""), ["command"]),
  action,
  resources: [resource],
  ...more,
});

test("changing a file never lasts, as its name isn't what gets written, and a read or a fetch says what it covers", async () => {
  const result = await run(
    Effect.gen(function* () {
      const changes = yield* Effect.forEach(
        ["edit", "write", "patch"],
        (action) =>
          ask(
            on(action, `${project}/src/app.ts`, {
              input: { path: `${project}/src/app.ts`, content: "one" },
            }),
          ),
      );

      const read = yield* ask(on("read", `${project}/.env`));
      const fetched = yield* ask(on("webfetch", "https://example.com/a"));

      return { changes, read, fetched };
    }),
  );

  const exact = (card: typeof result.read.card) =>
    card.choices.find((each) => each.id === "allow-exact")?.detail;

  expect(result.changes.map((each) => ids(each.card))).toEqual(
    result.changes.map(() => ["allow-once", "deny"]),
  );
  expect(exact(result.read.card)).toBe(
    "Reading that path and no other, from the same folder.",
  );
  expect(exact(result.fetched.card)).toBe(
    "Fetching that address and no other, from the same folder.",
  );
});

test("a saved answer that can't be read covers nothing, stops no other and is one error in the Log", async () => {
  const entries: Array<NewEntry> = [];

  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const held = yield* Service;

      yield* save(shell("git status"), "allow-project");
      yield* save(shell("git diff"), "allow-project");
      yield* save(shell("mise run check"), "allow-project");

      yield* sql`UPDATE standing_answers SET kinds = '{not-json' WHERE label LIKE '%git diff%'`;
      yield* sql`UPDATE standing_answers SET repos = '7' WHERE label LIKE '%mise run check%'`;

      return {
        covered: yield* covering([shell("git status")]),
        broken: yield* covering([shell("git diff"), shell("mise run check")]),
        card: (yield* ask(shell("git diff"))).card,
        listed: (yield* held.standing()).map((each) => each.label),
      };
    }),
    entries,
  );

  expect(result.covered[0]).toBeDefined();
  expect(result.broken).toEqual([undefined, undefined]);
  expect(ids(result.card)).toContain("allow-project");
  expect(result.listed).toEqual([expect.stringContaining("git status")]);

  // Their order goes by random ids
  const errors = entries.flatMap((entry) =>
    entry.level === "error" ? [entry.text] : [],
  );

  expect(errors).toHaveLength(2);
  expect(errors).toEqual(
    expect.arrayContaining([
      expect.stringContaining("git diff"),
      expect.stringContaining("mise run check"),
    ]),
  );
});

test("a lasting answer that arrives after a Deny saves and allows nothing", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const denied = yield* ask(shell("mise run check"));
      const waiting = yield* ask(shell("mise run check"));

      yield* choose(denied.card.id, "deny");

      const late = yield* held
        .answer({
          held: denied.card.id,
          choice: "allow-project",
          from: "inbox",
        })
        .pipe(Effect.flip);

      return {
        late: Predicate.isTagged(late, "AlreadyAnswered") && late.answer.choice,
        saved: yield* held.standing(),
        waiting: (yield* held.get({ held: waiting.card.id })).state,
      };
    }),
  );

  expect(result).toEqual({ late: "deny", saved: [], waiting: "open" });
});

test("no secret is written to the database or shown on a label", async () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const command = `GH_TOKEN=${secret} git push origin main`;
      const shelled = yield* save(shell(command), "allow-exact");

      const called = yield* ask(
        tool("gh.api", "GET user", { token: secret, password: "hunter2" }),
      );

      yield* choose(called.card.id, "allow-exact");

      return {
        shelled,
        again: yield* covering([shell(command)]),
        rows: JSON.stringify([
          yield* sql`SELECT * FROM standing_answers`,
          yield* sql`SELECT * FROM permission_records`,
          yield* sql`SELECT * FROM held`,
        ]),
      };
    }),
  );

  expect(result.again).toEqual([result.shelled?.id]);
  expect(result.rows).not.toContain(secret);
  expect(result.rows).not.toContain("hunter2");
});

/** An agent in a scratch folder, which no repository is known for. */
const folder = "/tmp/opencode/music-four/bs";

const piped = "cat -n a.log 2>&1 | grep -E 'RMS|Peak'";

const scratch = (command: string, extra: Partial<Asked> = {}): Asked => ({
  ...Struct.omit(shell(command), ["root", "repository", "pushRepository"]),
  directory: folder,
  workdir: folder,
  workRepos: [app, lib],
  ...extra,
});

/** What a worker sends to be drawn on the card. */
const drawn = (asked: Asked): NonNullable<NewHeld["permission"]> => ({
  id: asked.request,
  sentence: "Do it",
  tool: asked.action,
  code: "",
  language: "text",
  sessionTitle: "Work",
  machine: "desk",
  action: asked.action,
  resources: asked.resources,
});

test("with no repository, the exact command lasts for that folder on that machine and nothing else", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { card } = yield* ask(scratch(piped));
      const saved = yield* save(scratch(piped), "allow-folder");

      return {
        card,
        saved,
        covered: yield* covering([
          scratch(piped),
          scratch(piped, { machine: machine("laptop") }),
          scratch(piped, { directory: `${folder}/x`, workdir: `${folder}/x` }),
          scratch(`${piped} -c`),
          shell(piped, { directory: folder, workdir: folder, root: folder }),
        ]),
      };
    }),
  );

  const choice = result.card.choices.find((each) => each.id === "allow-folder");

  expect(choice?.label).toStartWith("Always allow only `cat ");
  expect(choice?.label).toEndWith("` in this folder");
  expect(choice?.detail).toBe(
    `Only these exact words, from \`${folder}\` on desk.`,
  );
  expect(result.saved.detail).toBe(choice?.detail);
  expect(result.saved.machine).toBe(machine("desk"));
  expect(result.saved.reach).toBe("repos");
  expect(result.covered).toEqual([
    result.saved.id,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

/** An agent's answer and its work's, on the request from the scratch folder. */
const onWork = (extra: Partial<Asked> = {}) =>
  Effect.gen(function* () {
    const { threaded } = yield* Pieces;

    return scratch(piped, { work: threaded, ...extra });
  });

/** A session as Upkeep keeps it, for an answer that ends with it. */
const started = (id: string, replaces: string | null = null) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) => sql`INSERT INTO sessions (id, title, role, owner,
        owner_coordinator, why, profile, machine, runner, directory, state,
        started_at, replaces)
        VALUES (${id}, 'Music worker', 'worker', '{}', 'general', 'Work',
          'default', 'desk', 'opencode', ${folder}, 'running',
          '2027-01-01T00:00:00Z', ${replaces})`,
    ),
  );

const end = (id: string) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(
      (sql) => sql`UPDATE sessions SET state = 'ended' WHERE id = ${id}`,
    ),
  );

test("allow for covers every call of those programs from that agent, and a line with anything more asks again", async () => {
  const other = { session: sessionId("ses_two") };

  const result = await run(
    Effect.gen(function* () {
      const asked = yield* onWork();
      const { card } = yield* ask(asked);
      const saved = yield* save(yield* onWork(), "allow-agent");

      return {
        card,
        saved,
        covered: yield* covering([
          scratch("cat b.log c.log | grep -c x"),
          scratch("grep -r x ."),
          shell("cat -v a"),
          scratch("timeout 5 cat a", { machine: machine("laptop") }),
        ]),
        asks: yield* covering([
          scratch("cat a | rm a"),
          scratch("cat $(ls)"),
          scratch("sudo cat a"),
          scratch("cat a\nrm a"),
          scratch("cat a | sort"),
          scratch("cat a", { required: true }),
          scratch("git push origin main"),
          scratch("cat a", other),
          scratch("", {
            action: "external_directory",
            resources: ["/srv/data/*"],
          }),
        ]),
      };
    }),
  );

  const ids_ = ids(result.card);

  expect(ids_).toEqual([
    "allow-once",
    "allow-folder",
    "allow-agent",
    "deny",
    "allow-until-done",
  ]);
  expect(result.card.choices[2]?.label).toBe(
    "Allow every `cat` and `grep` from this agent until it ends",
  );
  expect(result.card.choices[4]?.label).toBe(
    "Allow every `cat` and `grep` on this work until it's done",
  );
  expect(result.card.choices[2]?.detail).toBe(`${forAWhile} ${asksToo}`);
  expect(result.saved.session).toBe(session);
  expect(result.saved.reach).toBe("repos");
  expect(result.saved.detail).toEndWith("Ends when the agent ends.");
  expect(result.covered).toEqual(result.covered.map(() => result.saved.id));
  expect(result.asks).toEqual(result.asks.map(() => undefined));
});

test("an agent's allow for ends with it, or with a fresh session in its place", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* started(session);
      yield* started("ses_two");

      const held = yield* Service;
      const first = yield* save(scratch(piped), "allow-agent");

      const second = yield* save(
        scratch(piped, { session: sessionId("ses_two") }),
        "allow-agent",
      );

      const running = yield* covering([scratch(piped)]);

      yield* end(session);
      yield* started("ses_three", "ses_two");

      return {
        first,
        running,
        ended: yield* covering([
          scratch(piped),
          scratch(piped, { session: sessionId("ses_two") }),
        ]),
        left: yield* held.standing(),
        second,
      };
    }),
  );

  expect(result.first.detail).toEndWith(
    "Ends when the agent “Music worker” ends.",
  );
  expect(result.running).toEqual([result.first.id]);
  expect(result.ended).toEqual([undefined, undefined]);
  expect(result.left).toEqual([]);
});

test("a work's allow for covers its other agents on any machine, until the work is done", async () => {
  const other = {
    session: sessionId("ses_two"),
    machine: machine("laptop"),
  };

  const result = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { threaded, unthreaded } = yield* Pieces;
      const saved = yield* save(yield* onWork(), "allow-until-done");

      const working = yield* covering([
        yield* onWork(other),
        scratch(piped, { ...other, work: unthreaded }),
        scratch(piped, other),
      ]);

      yield* sql`UPDATE work SET state = 'done' WHERE id = ${threaded}`;

      const done = yield* covering([yield* onWork(other)]);

      // Opened again: what was given for the last go isn't
      yield* sql`UPDATE work SET state = 'todo' WHERE id = ${threaded}`;

      return {
        saved,
        working,
        done,
        again: yield* covering([yield* onWork(other)]),
      };
    }),
  );

  expect(result.saved.detail).toEndWith(
    "Ends when the work “Threaded” is done.",
  );
  expect(result.working).toEqual([result.saved.id, undefined, undefined]);
  expect(result.done).toEqual([undefined]);
  expect(result.again).toEqual([undefined]);
});

test("only the user's own answer allows for an agent or a work", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;
      const { card } = yield* ask(yield* onWork());

      const tries = yield* Effect.forEach(
        ["allow-folder", "allow-agent", "allow-until-done"],
        (choice) =>
          Effect.forEach(["session", "cli"] as const, (from) =>
            held
              .answer({ held: card.id, choice, from })
              .pipe(Effect.flip, Effect.map(Struct.get("_tag"))),
          ),
      );

      return { tries: tries.flat(), saved: yield* held.standing() };
    }),
  );

  expect(result.tries).toEqual(result.tries.map(() => "InvalidAnswer"));
  expect(result.saved).toEqual([]);
});

test("a line that only asks about a program offers that, and any answer for a while covers asking", async () => {
  const result = await run(
    Effect.gen(function* () {
      const help = scratch("sed --help");
      const { card } = yield* ask(help);
      const saved = yield* save(yield* onWork(), "allow-agent");

      return {
        card,
        saved,
        covered: yield* covering([
          scratch("sed --help; which sh"),
          scratch("ffprobe --version | grep -c x"),
        ]),
        asks: yield* covering([
          scratch("my-deploy --help"),
          scratch("sed a --help"),
          scratch("sed --help x"),
        ]),
      };
    }),
  );

  expect(result.card.choices.map((each) => each.label)).toContain(
    "Allow asking `sed` for `--help` or `--version` from this agent until it ends",
  );
  expect(result.covered).toEqual([result.saved.id, result.saved.id]);
  expect(result.asks).toEqual([undefined, undefined, undefined]);
});

test("a card with a lasting answer and no allow for says why not", async () => {
  const script = scratch("python3 x.py");

  const result = await run(ask(script, { permission: drawn(script) }));

  expect(ids(result.card)).toContain("allow-folder");
  expect(result.card.permission?.noLasting).toBe(
    'No "Allow for" here: this line runs a script, which could do anything.',
  );
});

test("a card with no lasting answer says why, and one with an answer doesn't", async () => {
  const edit = scratch("", { action: "edit", resources: ["a.ts"] });
  const none = Struct.omit(edit, ["command"]);

  const result = await run(
    Effect.gen(function* () {
      const without = yield* ask(none, { permission: drawn(none) });
      const asked = scratch(piped);
      const offered = yield* ask(asked, { permission: drawn(asked) });

      return { without: without.card, offered: offered.card };
    }),
  );

  expect(result.without.permission?.noLasting).toBe(
    `No "Always allow" or "Allow for" here: the answer would name the file, not what gets written in it.`,
  );
  expect(result.offered.permission?.noLasting).toBeUndefined();
});

test("gh.repo_create with no owner doesn't save a broken repository name", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Service;

      const askBare = Struct.omit(
        tool("gh.repo_create", "weather-archive private", {
          name: "weather-archive",
          visibility: "private",
        }),
        ["repository", "pushRepository"],
      );

      const { card } = yield* ask(askBare);

      return {
        choices: card.choices.map((each) => each.label),
        saved: yield* held.standing(),
      };
    }),
  );

  expect(
    result.choices.every((label) => !label.includes("in weather-archive")),
  ).toBe(true);
});
