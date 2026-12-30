/**
 * The right column's Automations browser suite, on the sheet opened at
 * `?sheet=automations`, a wide sheet with the list on the left and
 * `?sheet=automations`, a wide sheet with a table of the automations and
 * the picked one beside it (a page of its own on a phone). The server
 * starts with automations across coordinators (one imported and so off, one
 * that needs a repository, one review like Bugbot that needs a repository and
 * a target, one that runs on a schedule, one that needs nothing), a
 * coordinator's stages on two machines (a group for each machine, folded),
 * their wiki pages for the editor, and a parked repository; mid-trial a
 * worker claims the open runs and ends them held. The page can filter
 * (search, states, trigger kinds), fold and open a group, pick a row, close
 * it or go back from its page, switch an automation from its row or its menu,
 * fill the repository and target, run it by hand, try it, edit its definition
 * (fine or broken), check it on the server and save it.
 *
 * Invariants: every automation the filters leave shows, unless its group is
 * folded, with its state as the server has it, the imported one with its
 * source and off to begin with, and none the filters rule out shows; a stage
 * is in its machine's group and named by its job; the repositories parked as a
 * whole show in a group of their own; the picked automation, and only it, has
 * its details; the gate's refusals are the server's (an off automation refused
 * by hand, a parked repository refused); Try it shows the run waiting until a
 * worker ends it, then every output held, whether an agent started and the
 * step that decided; the open runs listed are the server's; a definition's
 * inline issues and the server's check agree; a save that fails keeps the
 * text and says why. The suite's server has no wiki checkout, so a save can't
 * land and "a saved edit shows in the list" is not checked here.
 */
import * as Automations from "@upkeep/api/automations/Service";
import { Trigger } from "@upkeep/api/automations/Schema";
import { AutomationId, RepoSlug } from "@upkeep/api/ids";
import * as Machines from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import * as Runs from "@upkeep/api/runs/Service";
import { Output, StepCall } from "@upkeep/api/steps";
import { machineId } from "@upkeep/system-test/harness";
import { Effect, Schema } from "effect";
import { seedAutomation, seedPage } from "./live/seed.ts";
import {
  type Action,
  choice,
  expect,
  rightTest,
  rowsOf,
} from "./live/suite.ts";
import { serverView } from "./system-harness.ts";

const stages = [
  "machine-desktop-clean",
  "machine-desktop-gh",
  "machine-laptop-clean",
  "machine-laptop-gh",
];

const ids = ["pins", "bugbot", "quiet", "imported", "nightly", ...stages];

const queries = ["", "bug", "machine-", "zzz"];
const stateChips = ["On", "Off", "Imported", "Failing", "Parked"];
const kindChips = ["Schedule", "Event", "By hand"];

/** What the heading of a group of the table says. */
const headingOf = (group: string) => {
  if (group === "parks") return "Parked repositories";

  const name = group.replace("machine:", "");

  return name.charAt(0).toUpperCase() + name.slice(1);
};

type Act = { kind: "work"; n: number };

const View = Schema.Struct({
  automations: Schema.Record(
    Schema.String,
    Schema.Struct({
      enabled: Schema.Boolean,
      source: Schema.String,
      coordinator: Schema.String,
      title: Schema.String,
    }),
  ),
  open: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  parks: Schema.Array(Schema.String),
});

const definitionOf = (
  id: string,
  title: string,
  step: string,
  when = "any-time",
) =>
  [
    "---",
    `id: ${id}`,
    `title: ${title}`,
    "description: Seeded for the browser suite",
    "coordinator: upkeep",
    "enabled: true",
    "triggers:",
    "  - by-hand: {}",
    `when: ${when}`,
    "coalesce: none",
    "steps:",
    `  - ${step}: {}`,
    "---",
    "",
    "Free Markdown.",
    "",
  ].join("\n");

const steps = new Map([
  ["pins", "labels"],
  ["bugbot", "review"],
  ["quiet", "noop"],
  ["imported", "noop"],
]);

/** The step an automation's definition starts with, as its file writes it. */
const stepOf = (id: string) => steps.get(id) ?? "noop";

/** The trigger kind of every seeded automation: one runs on a schedule, the rest by hand. */
const kindOf = (id: string) => (id === "nightly" ? "schedule" : "hand");

const parkedRepo = "timmo001/dotfiles";

const seed = Effect.gen(function* () {
  yield* seedAutomation({
    id: "pins",
    title: "Keep labels",
    coordinator: "upkeep",
    steps: [StepCall.cases.labels.make({})],
  });
  yield* seedAutomation({
    id: "bugbot",
    title: "Bugbot",
    coordinator: "kestrel",
    steps: [StepCall.cases.review.make({})],
  });
  yield* seedAutomation({
    id: "quiet",
    title: "Quiet check",
    coordinator: "upkeep",
  });
  yield* seedAutomation({
    id: "imported",
    title: "Imported nightly",
    coordinator: "machines",
    source: "grok-build",
  });
  yield* seedAutomation({
    id: "nightly",
    title: "Nightly sweep",
    coordinator: "upkeep",
    triggers: [Trigger.cases.Schedule.make({ cron: "0 3 * * *" })],
  });

  for (const stage of stages) {
    const [, machine = "", ...rest] = stage.split("-");

    yield* seedAutomation({
      id: stage,
      title: `${machine} ${rest.join("-")}`,
      coordinator: "machines",
      machine,
    });
  }

  for (const id of ids)
    yield* seedPage({
      path: `automations/${id}`,
      title: id,
      kind: "automation",
      markdown: definitionOf(id, id, stepOf(id)),
    });

  yield* Machines.Service.use((machines) =>
    machines.hello({
      machine: machineId("workerA"),
      protocol,
      version: "0.0.0-test",
      instance: "workerA-process",
      capabilities: {
        os: "linux",
        arch: "x64",
        runners: [],
        tools: [],
        steps: [],
      },
    }),
  );

  yield* Runs.Service.use((runs) =>
    runs.park({
      repo: RepoSlug.make(parkedRepo),
      reason: "Parked for the suite",
    }),
  );
}).pipe(Effect.orDie);

const act = (action: Act) =>
  Effect.gen(function* () {
    const runs = yield* Runs.Service;
    const machine = machineId("workerA");

    for (const run of yield* runs.claim({ machine, lanes: 4 }))
      yield* runs.finish({
        key: `end-${action.n}-${run.id}`,
        run: run.id,
        machine,
        result: "held",
        summary: "Held for the suite",
        steps: [
          {
            outcome: "held",
            summary: "",
            findings: [],
            outputs: [],
            agent: false,
          },
        ],
        outputs: [
          Output.cases.Report.make({
            id: `report-${run.id}`,
            title: "A report",
            markdown: "Held, not shared",
          }),
        ],
        agent: false,
      });
  }).pipe(Effect.ignore);

const observe = Effect.gen(function* () {
  const automations = yield* Automations.Service;
  const runs = yield* Runs.Service;
  const listed = yield* automations.list({});

  const found: Record<
    string,
    { enabled: boolean; source: string; coordinator: string; title: string }
  > = {};

  const open: Record<string, ReadonlyArray<string>> = {};

  for (const automation of listed) {
    const id = automation.definition.id;

    found[id] = {
      enabled: automation.enabled,
      source: automation.definition.source ?? "",
      coordinator: automation.definition.coordinator,
      title: automation.definition.title,
    };
    open[id] = (yield* runs.list({ automation: AutomationId.make(id) })).map(
      (run) => run.id,
    );
  }

  return {
    automations: found,
    open,
    parks: (yield* runs.parks()).map(
      (park) => `${park.repo}:${park.automation ?? ""}`,
    ),
  };
}).pipe(Effect.orDie);

const repos = ["", "timmo001/upkeep", parkedRepo];
const targets = ["", "12", "main..feature"];

const words = (text: string | undefined) =>
  (text ?? "").split(",").filter((word) => word !== "");

export default rightTest<never, Act>({
  id: "automations",
  sheet: "automations",
  maxSteps: 40,
  seed,
  act,
  observe,
  choices: (w, snap) => {
    const rows = rowsOf(snap, "upkeep-automations");
    const host = snap.hosts["upkeep-automations"] ?? {};
    const open = rows.filter((row) => row.row.startsWith("details:"));
    const here = new Set(rows.map((row) => row.row));

    return [
      choice<Action<never, Act>>({ page: { kind: "resize", to: "wide" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "narrow" } }),
      choice<Action<never, Act>>({ page: { kind: "resize", to: "phone" } }),
      ...ids.flatMap((id) =>
        here.has(id)
          ? [
              ...(["right", "key", "hold"] as const).flatMap((via) =>
                [undefined, "enable" as const].map((pick) =>
                  choice<Action<never, Act>>({
                    page: {
                      kind: "menu",
                      selector: `upkeep-automations [data-row="${id}"]`,
                      via,
                      ...(pick !== undefined && { pick }),
                    },
                  }),
                ),
              ),
              choice<Action<never, Act>>({
                page: {
                  kind: "press",
                  selector: `upkeep-automations tr[data-key="row:${id}"] > td > .press`,
                },
              }),
              choice<Action<never, Act>>({
                page: {
                  kind: "press",
                  selector: `upkeep-automations tr[data-key="row:${id}"] input[role="switch"]`,
                },
              }),
            ]
          : [],
      ),
      ...queries.map((value) =>
        choice<Action<never, Act>>({
          page: {
            kind: "fill",
            selector: `upkeep-automations gw-filter-bar input`,
            value,
          },
        }),
      ),
      ...[...stateChips, ...kindChips].map((label) =>
        choice<Action<never, Act>>({
          page: {
            kind: "press",
            selector: `upkeep-automations gw-filter-bar gw-button.choice:has-text("${label}")`,
          },
        }),
      ),
      ...[
        ...new Set([
          ...rows.flatMap((row) => row.data["group"] ?? []),
          ...words(host["folded"]),
        ]),
      ].map((group) =>
        choice<Action<never, Act>>({
          page: {
            kind: "press",
            selector: `upkeep-automations [part~="group"]:has-text("${headingOf(group)}") [aria-expanded]`,
          },
        }),
      ),
      ...(rows.every((row) => row.data["title"] === undefined)
        ? [
            choice<Action<never, Act>>({
              page: {
                kind: "press",
                selector: `upkeep-automations [part~="none-clear"]`,
              },
            }),
          ]
        : []),
      ...(host["page"] === "split" && (host["selected"] ?? "") !== ""
        ? [
            choice<Action<never, Act>>({
              page: {
                kind: "press",
                selector: `upkeep-automations [data-action="close"]`,
              },
            }),
          ]
        : []),
      ...["ArrowDown", "ArrowUp", "Home", "End"].map((key) =>
        choice<Action<never, Act>>({ page: { kind: "key", key } }),
      ),
      ...(host["page"] === "detail"
        ? [
            choice<Action<never, Act>>({
              page: {
                kind: "press",
                selector: `upkeep-automations [data-back]`,
              },
            }),
            choice<Action<never, Act>>({ page: { kind: "close" } }),
          ]
        : []),
      ...open.flatMap((details) => {
        const id = details.row.slice("details:".length);
        const within = `upkeep-automations [data-details="${id}"]`;
        const editing = rows.some((row) => row.row === `editor:${id}`);

        return [
          ...(details.data["fields"]?.includes("repo") === true
            ? repos.map((value) =>
                choice<Action<never, Act>>({
                  page: {
                    kind: "fill",
                    selector: `${within} [data-input="repo"] input`,
                    value,
                  },
                }),
              )
            : []),
          ...(details.data["fields"]?.includes("target") === true
            ? targets.map((value) =>
                choice<Action<never, Act>>({
                  page: {
                    kind: "fill",
                    selector: `${within} [data-input="target"] input`,
                    value,
                  },
                }),
              )
            : []),
          choice<Action<never, Act>>({
            page: {
              kind: "press",
              selector: `${within} [data-detail-switch] input[role="switch"]`,
            },
          }),
          choice<Action<never, Act>>({
            page: { kind: "press", selector: `${within} [data-action="run"]` },
          }),
          choice<Action<never, Act>>({
            page: { kind: "press", selector: `${within} [data-action="try"]` },
          }),
          ...(editing
            ? [
                choice<Action<never, Act>>({
                  page: {
                    kind: "fill",
                    selector: `${within} textarea`,
                    value: definitionOf(id, `${id} edited`, stepOf(id)),
                  },
                }),
                choice<Action<never, Act>>({
                  page: {
                    kind: "fill",
                    selector: `${within} textarea`,
                    value: definitionOf(
                      id,
                      `${id} broken`,
                      stepOf(id),
                      "whenever",
                    ),
                  },
                }),
                choice<Action<never, Act>>({
                  page: {
                    kind: "press",
                    selector: `${within} [data-action="validate"]`,
                  },
                }),
                choice<Action<never, Act>>({
                  page: {
                    kind: "press",
                    selector: `${within} [data-action="save"]`,
                  },
                }),
              ]
            : [
                choice<Action<never, Act>>({
                  page: {
                    kind: "press",
                    selector: `${within} [data-action="edit"]`,
                  },
                }),
              ]),
        ];
      }),
      ...(rows.some(
        (row) =>
          row.row.startsWith("open-run:") ||
          (row.row.startsWith("trial:") && row.data["state"] === "queued"),
      )
        ? [choice<Action<never, Act>>({ server: { kind: "work", n: w.step } })]
        : []),
    ];
  },
  check: (w, snap) => {
    const view = serverView(w, View);
    const host = snap.hosts["upkeep-automations"] ?? {};
    const rows = rowsOf(snap, "upkeep-automations");

    const [asked = "", enabled] = (host["fromMenu"] ?? "").split(":");

    if (asked !== "")
      expect(
        String(view.automations[asked]?.enabled),
        "a-rows-menu-lands-as-its-switch-would",
      ).toEqual(enabled ?? "");

    if (host["load"] !== "ready") return;

    const filters = {
      query: (host["query"] ?? "").toLowerCase().split(/\s+/).filter(Boolean),
      owner: host["owner"] ?? "",
      states: words(host["states"]),
      kinds: words(host["kinds"]),
      folded: words(host["folded"]),
    };

    const shown = rows.filter((row) => row.data["title"] !== undefined);

    const groupOf = (id: string) =>
      id.startsWith("machine-")
        ? `machine:${id.split("-")[1]}`
        : (view.automations[id]?.coordinator ?? "");

    // What the filters rule out, from what the page knows: the server's state, and the page's own parks and outcomes
    const passes = (id: string, row?: (typeof shown)[number]) => {
      const found = view.automations[id];
      const text = `${found?.title ?? ""} ${id}`.toLowerCase();

      const stateOf = new Map([
        ["on", found?.enabled],
        ["off", found === undefined ? undefined : !found.enabled],
        ["imported", found === undefined ? undefined : found.source !== ""],
        [
          "failing",
          row === undefined ? undefined : row.data["outcome"] === "failed",
        ],
        [
          "parked",
          row === undefined ? undefined : row.data["parked"] === "true",
        ],
      ]);

      const query = filters.query.every((word) => text.includes(word));

      const owner =
        filters.owner === "" || found?.coordinator === filters.owner;

      const chosen =
        filters.states.length === 0 ||
        filters.states.some((state) => stateOf.get(state) === true);

      const kind =
        filters.kinds.length === 0 || filters.kinds.includes(kindOf(id));

      return {
        leaves: found !== undefined && query && owner && chosen && kind,
        // Whether the page's own parks and outcomes, which the server view lacks, can decide it
        decided:
          row !== undefined ||
          !filters.states.some((state) => stateOf.get(state) === undefined),
      };
    };

    for (const row of shown) {
      const found = view.automations[row.row];

      // A switch still on its way to the server says what it was
      if (row.data["busy"] !== "switch") {
        expect(
          passes(row.row, row).leaves,
          "none-the-filters-rule-out-shows",
        ).toEqual(true);
        expect(
          row.data["enabled"],
          "a-switch-says-what-the-server-has",
        ).toEqual(String(found?.enabled));
      }

      expect(row.data["source"], "an-imported-one-shows-its-source").toEqual(
        found?.source,
      );
      expect(
        row.data["coordinator"],
        "it-is-grouped-by-its-coordinator",
      ).toEqual(found?.coordinator);
      expect(
        filters.folded.includes(row.data["group"] ?? ""),
        "a-folded-group-shows-no-rows",
      ).toEqual(false);
    }

    // With nothing hiding a row, every automation the filters leave is there
    // With nothing hiding a row, every automation the filters leave is there.
    // Behind a detail page the table is hidden, and draws nothing
    for (const id of Object.keys(view.automations)) {
      const left = passes(id);

      if (
        host["page"] !== "detail" &&
        left.leaves &&
        left.decided &&
        !filters.folded.includes(groupOf(id))
      )
        expect(
          shown.some((row) => row.row === id),
          "every-automation-the-filters-leave-shows",
        ).toEqual(true);
    }

    if (w.step === 0)
      expect(
        shown.find((row) => row.row === "imported")?.data["enabled"],
        "an-imported-one-starts-off",
      ).toEqual("false");

    // A stage is in its machine's group, named by its job, and the rest in their coordinator's
    for (const row of shown) {
      const stage = row.row.startsWith("machine-");

      expect(row.data["group"], "it-is-in-its-group").toEqual(
        stage
          ? `machine:${row.row.split("-")[1]}`
          : view.automations[row.row]?.coordinator,
      );

      if (stage)
        expect(
          row.text.toLowerCase().startsWith(row.row.split("-")[2] ?? ""),
          "a-stage-is-named-by-its-job",
        ).toEqual(true);
    }

    // The repositories parked as a whole are a group of their own
    expect(
      rows
        .filter((row) => row.row.startsWith("park:"))
        .map((row) => row.row.slice("park:".length))
        .toSorted(),
      "parks-are-the-servers",
    ).toEqual(
      !filters.folded.includes("parks") &&
        filters.owner === "" &&
        filters.kinds.length === 0 &&
        (filters.states.length === 0 || filters.states.includes("parked")) &&
        filters.query.every((word) => parkedRepo.includes(word))
        ? [...view.parks].toSorted()
        : [],
    );

    // Only the picked automation has its details
    const expanded = rows
      .filter((row) => row.row.startsWith("details:"))
      .map((row) => row.row.slice("details:".length));

    expect(expanded, "only-the-picked-one-has-details").toEqual(
      host["selected"] !== undefined &&
        host["selected"] !== "" &&
        view.automations[host["selected"]] !== undefined
        ? [host["selected"]]
        : [],
    );

    if (host["page"] === "detail")
      expect(
        host["selected"] !== "",
        "a-detail-page-has-something-picked",
      ).toEqual(true);

    for (const row of rows.filter((each) => each.row.startsWith("details:"))) {
      const found = view.automations[row.row.slice("details:".length)];

      if (found !== undefined && found.source !== "")
        expect(
          row.text.includes(`Imported from ${found.source}`),
          "an-imported-one-says-so",
        ).toEqual(true);
    }

    // The runs listed under the details that are open are the server's
    expect(
      rows
        .filter((row) => row.row.startsWith("open-run:"))
        .map((row) => row.row.slice("open-run:".length))
        .toSorted(),
      "open-runs-are-the-servers",
    ).toEqual(expanded.flatMap((id) => view.open[id] ?? []).toSorted());

    for (const row of rows) {
      if (row.row.startsWith("decision:")) {
        const id = row.row.slice("decision:".length);

        if (row.data["reason"] === "off")
          expect(
            view.automations[id]?.enabled,
            "an-off-refusal-is-for-an-off-automation",
          ).toEqual(false);

        if (row.data["reason"] === "parked")
          expect(
            view.parks.length > 0,
            "a-parked-refusal-is-for-a-parked-repository",
          ).toEqual(true);
      }

      if (row.row.startsWith("trial:")) {
        const id = row.row.slice("trial:".length);

        if (
          row.data["state"] === "queued" &&
          row.data["decision"] !== "Refused"
        )
          expect(
            (view.open[id] ?? []).length > 0,
            "a-trial-waiting-has-a-run-waiting",
          ).toEqual(true);

        if (row.data["state"] === "ended") {
          expect(
            row.data["result"],
            "a-trial-ends-as-the-worker-ended-it",
          ).toEqual("held");
          expect(row.data["held"], "every-output-is-held").toEqual("1");
          expect(row.data["agent"], "no-agent-started").toEqual("false");
          expect(row.text.includes("no agent"), "it-says-no-agent").toEqual(
            true,
          );
          expect(row.data["decided"], "the-step-that-decided-is-named").toEqual(
            stepOf(id),
          );
        }
      }

      if (row.row.startsWith("details:")) {
        const id = row.row.slice("details:".length);

        const editor = rows.find((each) => each.row === `editor:${id}`);

        if (editor !== undefined) {
          const issues = rows.filter((each) => each.row.startsWith("issue:"));
          const checked = rows.find((each) => each.row === "checked");

          if (checked?.data["checked"] === "valid")
            expect(issues.length, "the-server-accepts-what-parses").toEqual(0);

          if (checked?.data["checked"] === "invalid")
            expect(
              issues.length > 0,
              "the-server-refuses-what-doesnt-parse",
            ).toEqual(true);

          const failure = rows.find((each) => each.row === "failure");

          if (failure?.data["failure"] === "invalid")
            expect(
              issues.length > 0,
              "a-refused-save-shows-its-issues",
            ).toEqual(true);

          if (failure !== undefined)
            expect(
              editor.data["dirty"],
              "a-save-that-failed-keeps-the-text",
            ).toEqual("true");
        }
      }
    }
  },
});
