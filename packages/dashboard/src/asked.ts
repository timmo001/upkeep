/**
 * What a run was asked to do, from the command that queued it: the inputs it
 * was given, and the prompt, comment or note a person wrote for it, for the
 * run page to show from the moment it's queued. Every kind of command is
 * matched, so a new one can't be left out. Pure, so it's read without a page.
 */
import type { Domain } from "@upkeep/api";
import { Match } from "effect";

/** One input a command carries, by how the page shows it. */
export type Input =
  | { readonly kind: "text"; readonly label: string; readonly value: string }
  | { readonly kind: "code"; readonly label: string; readonly value: string }
  | { readonly kind: "link"; readonly label: string; readonly url: string }
  | {
      readonly kind: "repos";
      readonly label: string;
      readonly repos: ReadonlyArray<string>;
    }
  | { readonly kind: "run"; readonly label: string; readonly id: string };

/** Text a person wrote for the run, read as markdown. */
export interface Written {
  readonly label: string;
  readonly body: string;
}

export interface Asked {
  readonly inputs: ReadonlyArray<Input>;
  readonly written: ReadonlyArray<Written>;
}

const text = (label: string, value: string): Input => ({
  kind: "text",
  label,
  value,
});

const code = (label: string, value: string): Input => ({
  kind: "code",
  label,
  value,
});

const link = (label: string, url: string): Input => ({
  kind: "link",
  label,
  url,
});

const repos = (label: string, names: ReadonlyArray<string>): Input => ({
  kind: "repos",
  label,
  repos: names,
});

const worker = (name: string | null) =>
  text("Worker", name ?? "Any worker that takes it");

/** Words such as `request-changes` as `Request changes`. */
const words = (value: string) => {
  const spaced = value.replaceAll("-", " ");

  return `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`;
};

const when = (schedule: Domain.ScheduleWhen) =>
  "in" in schedule
    ? `In ${schedule.in}`
    : "at" in schedule
      ? `At ${schedule.at}`
      : "every" in schedule
        ? `Every ${schedule.every}`
        : `On cron ${schedule.cron}`;

/** Text that's there, or nothing for text left out or empty. */
const wrote = (label: string, body: string | null | undefined) =>
  body == null || body.trim() === "" ? [] : [{ label, body }];

const session = (command: {
  readonly worker: string;
  readonly session: string;
  readonly directory: string;
  readonly title: string;
}) => [
  worker(command.worker),
  text("Title", command.title),
  code("Session", command.session),
  code("Directory", command.directory),
];

const schedule = (command: {
  readonly kind: string;
  readonly worker: string;
  readonly session: string;
  readonly schedule: string;
}): Asked => ({
  inputs: [
    text("Do", words(command.kind.replace("schedule-", ""))),
    worker(command.worker),
    code("Session", command.session),
    code("Schedule", command.schedule),
  ],
  written: [],
});

/** The inputs and writing of the command that queued a run. */
export const askedOf = (command: Domain.Command): Asked =>
  Match.value(command).pipe(
    Match.discriminatorsExhaustive("kind")({
      "mark-read": (each): Asked => ({
        inputs: [code("Notification thread", each.thread)],
        written: [],
      }),
      "attention-detail": (each): Asked => ({
        inputs: [link("Item", each.url), code("Fingerprint", each.fingerprint)],
        written: [],
      }),
      review: (each): Asked => ({
        inputs: [
          link("Pull request", each.url),
          text("Review", words(each.event)),
          ...(each.merge === undefined
            ? []
            : [text("Then merge", words(each.merge))]),
        ],
        written: wrote("Review", each.body),
      }),
      "plannotator-review": (each): Asked => ({
        inputs: [link("Pull request", each.url), worker(each.worker)],
        written: [],
      }),
      comment: (each): Asked => ({
        inputs: [link("On", each.url)],
        written: wrote("Comment", each.body),
      }),
      merge: (each): Asked => ({
        inputs: [
          link("Pull request", each.url),
          text("Method", words(each.method)),
        ],
        written: [],
      }),
      "start-agent": (each): Asked => ({
        inputs: [
          link("Item", each.url),
          worker(each.worker),
          ...(each.repo === undefined ? [] : [repos("Starts in", [each.repo])]),
        ],
        written: wrote("Prompt", each.prompt),
      }),
      "open-session": (each): Asked => ({
        inputs: [
          worker(each.worker),
          ...(each.title === undefined ? [] : [text("Title", each.title)]),
          ...(each.pane === undefined ? [] : [code("Pane", each.pane)]),
          ...(each.session === undefined
            ? []
            : [code("Session", each.session)]),
          ...(each.machine === undefined || each.machine === null
            ? []
            : [text("Machine", each.machine)]),
          ...(each.directory === undefined || each.directory === ""
            ? []
            : [code("Directory", each.directory)]),
        ],
        written: [],
      }),
      "ask-inbox": (each): Asked => ({
        inputs: [
          ...session(each),
          ...(each.run === undefined
            ? []
            : [{ kind: "run", label: "For", id: each.run } as const]),
        ],
        written: [],
      }),
      "proposal-build": (each): Asked => ({
        inputs: [code("Proposal", each.proposal)],
        written: [],
      }),
      "proposal-apply": (each): Asked => ({
        inputs: [code("Proposal", each.proposal)],
        written: [],
      }),
      "proposal-revise": (each): Asked => ({
        inputs: [code("Proposal", each.proposal)],
        written: wrote("Comment", each.comment),
      }),
      "skill-start": (each): Asked => ({
        inputs: [
          repos("Repository", [each.repo]),
          text("Title", each.title),
          text("Work", words(each.work)),
          ...(each.skills.length === 0
            ? []
            : [text("Skills", each.skills.join(", "))]),
        ],
        written: wrote("Why", each.reason),
      }),
      "skill-approve": (each): Asked => ({
        inputs: [code("Held change", each.change)],
        written: [],
      }),
      "skill-revise": (each): Asked => ({
        inputs: [
          code("Held change", each.change),
          text(
            "Worker",
            each.worker ?? "Any worker, starting again from its patch",
          ),
        ],
        written: wrote("Comment", each.comment),
      }),
      "skill-open": (each): Asked => ({
        inputs: [code("Held change", each.change), worker(each.worker)],
        written: [],
      }),
      machine: (each): Asked => ({
        inputs: [worker(each.worker)],
        written: [],
      }),
      change: (each): Asked => ({
        inputs: [
          repos(
            each.repos.length === 1 ? "Repository" : "Repositories",
            each.repos,
          ),
        ],
        written: wrote("Prompt", each.prompt),
      }),
      "wiki-survey": (each): Asked => ({
        inputs: [repos("Repository", [each.repo])],
        written: wrote("Head start", each.instructions),
      }),
      "change-agent": (each): Asked => ({
        inputs: [
          repos(
            each.repos.length === 1 ? "Repository" : "Repositories",
            each.repos,
          ),
          worker(each.worker),
        ],
        written: wrote("Prompt", each.prompt),
      }),
      assist: (each): Asked => ({
        inputs: [
          link("Item", each.url),
          ...(each.evidence === undefined || each.evidence.length === 0
            ? []
            : [text("Evidence", each.evidence.map(words).join(", "))]),
          ...(each.agent === undefined ? [] : [text("Agent", each.agent)]),
          ...(each.hold === true ? [text("Hold", "Wait for approval")] : []),
          ...(each.revise === undefined
            ? []
            : [code("Redoes draft", each.revise.draft)]),
        ],
        written: [
          ...wrote("Ask", each.ask),
          ...wrote("Note on the draft", each.revise?.note),
        ],
      }),
      "release-agent": (each): Asked => ({
        inputs: [
          repos("Repository", [each.repo]),
          worker(each.worker),
          code("Comparison", each.snapshot),
        ],
        written: [],
      }),
      "schedule-pause": schedule,
      "schedule-resume": schedule,
      "schedule-delete": schedule,
      "schedule-add": (each): Asked => ({
        inputs: [
          worker(each.worker),
          code("Session", each.session),
          ...(each.name === undefined ? [] : [text("Name", each.name)]),
          text("When", when(each.when)),
          ...(each.condition === undefined
            ? []
            : [code("Only once this passes", each.condition)]),
        ],
        written: wrote("Prompt", each.prompt),
      }),
      "catch-up": (each): Asked => ({
        inputs: [worker(each.worker)],
        written: [],
      }),
      "catch-up-agent": (each): Asked => ({
        inputs: [
          worker(each.worker),
          text("Section", each.section),
          ...(each.key === null ? [] : [code("Group", each.key)]),
        ],
        written: wrote("Prompt", each.prompt),
      }),
      "shepherd-merge": (each): Asked => ({
        inputs: [
          link(
            "Pull request",
            `https://github.com/${each.repo}/pull/${each.number}`,
          ),
          text("Method", "Squash"),
        ],
        written: [],
      }),
      report: (each): Asked => ({
        inputs: [text("Report", each.reportId)],
        written: [],
      }),
    }),
  );
