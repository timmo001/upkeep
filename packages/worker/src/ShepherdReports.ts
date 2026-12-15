/**
 * Reports Shepherd's fixes in the Plannotator Inbox and acts on your answers
 * to held ones. Once a minute the worker that made each fix posts it: in the
 * thread its pull request was pushed from, or else in a "Shepherd: <pull
 * request>" thread of its own, as it is when that thread is on another
 * machine, which can't be written to from here. A Ship or a Show is a line,
 * with links to its run and its agent's session and a Show's patch
 * attached. A held fix with a commit, on one pull request or a stack, is a
 * guided review of its diff that asks for your verdict, as any change for
 * review is: its Approve pushes it and Send feedback sends it back with your
 * notes. Any other Ask or follow-up says what's held and why, with the same
 * links and the patch, then asks. Your answer, from the review, that question
 * or the dashboard, is acted on here, where the held commit is: Approve puts
 * it on the branch's tip, merged on its own or reapplied in a stack when the
 * branch moved since, and pushes it, Send back leaves it and your note to the
 * next fix, and Drop lets it go. Then it says what came of it in the same
 * thread. Once a pull request merges or closes, it's told in its thread,
 * which is then archived.
 */
import { type Api, Client, Domain } from "@upkeep/api";
import {
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Schedule,
  Schema,
} from "effect";
import { run } from "./Command";
import { reason } from "./Failure";
import * as InboxTell from "./InboxTell";
import * as Notify from "./Notify";
import { RunLog } from "./RunLog";
import * as Settings from "./settings";
import {
  matchOrigin,
  mergeHeld,
  prepare,
  push,
  worktreeId,
} from "./jobs/shepherd-fix";
import * as PullRequests from "./shepherd/PullRequests";
import {
  abort,
  carry,
  detach,
  judge,
  localTips,
  PushRefused,
  pushStack,
  restack,
  Restacked,
} from "./shepherd/Restack";
import * as Talk from "./shepherd/Talk";
import * as Worktrees from "./Worktrees";

/** Where a fix's message points: its run's dashboard page, as a link. */
export interface Links {
  readonly run: string | null;
}

/** A fix's links as a message ends with them, or nothing without one. */
const linksLine = (links: Links) =>
  links.run === null ? "" : `[Run](${links.run})`;

/** A one-line message with its links after it. */
const oneLine = (text: string, links: Links) =>
  [text.trimEnd(), linksLine(links)].filter((part) => part !== "").join(" ");

const settingName: Record<Domain.ShepherdSetting, string> = {
  "hands-off": "Hands-off",
  light: "Light",
  standard: "Standard",
  strict: "Strict",
};

const nameOf = (pr: Domain.ShepherdPr) => `${pr.repo}#${pr.number ?? "?"}`;

const prLink = (pr: Domain.ShepherdPr) =>
  pr.number === null
    ? nameOf(pr)
    : `[${nameOf(pr)}](https://github.com/${pr.repo}/pull/${pr.number})`;

const commitLink = (pr: Domain.ShepherdPr, sha: string) =>
  `[${sha.slice(0, 7)}](https://github.com/${pr.repo}/commit/${sha})`;

/** The agent's summary, kept to a length a message can carry. */
const summaryOf = (fix: Domain.ShepherdFix) => {
  const text = fix.summary?.trim() ?? "";

  return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
};

/** Its first line, for a Ship's one line. */
const firstLine = (fix: Domain.ShepherdFix) => {
  const line = summaryOf(fix)
    .split("\n")
    .find((each) => each.trim() !== "");

  return line === undefined
    ? ""
    : line.length > 300
      ? `${line.slice(0, 300)}…`
      : line;
};

/** The choices a held fix's question offers, by whether there's a commit to push. */
export const choicesOf = (fix: Domain.ShepherdFix) =>
  fix.outcome === "follow-up"
    ? (["Fix it here", "Leave it"] as const)
    : fix.commit === null
      ? (["Agree, change nothing", "Send back"] as const)
      : (["Approve", "Send back", "Drop"] as const);

/** Whether a report is a stack's fix, of more than one pull request. */
const isStack = (report: Api.ShepherdReport) => report.layers.length > 1;

/** A stack's name in a message: its repository and pull requests. */
const stackName = (report: Api.ShepherdReport) =>
  `${report.pr.repo} stack ${report.layers.map(({ pr }) => `#${pr.number ?? "?"}`).join(", ")}`;

/** A stack's fix as one: held or pushed when any of its layers is. */
const stackFix = (report: Api.ShepherdReport): Domain.ShepherdFix => ({
  ...report.fix,
  commit:
    report.layers.find((layer) => layer.fix.commit !== null)?.fix.commit ??
    null,
});

/** What each layer of a stack's fix got, a line each. */
const layerLines = (report: Api.ShepherdReport, held: boolean) =>
  report.layers.map(({ fix, pr }) =>
    fix.commit === null
      ? `- ${prLink(pr)}: unchanged`
      : `- ${prLink(pr)}: ${held && !fix.pushed ? "held" : "pushed"} ${commitLink(pr, fix.commit)}`,
  );

/** What a held fix's message holds, by what it's about. */
interface Held {
  readonly fix: Domain.ShepherdFix;
  readonly heading: string;
  /** Why it waits for you, in a sentence. */
  readonly held: string;
  /** Lines between that and the summary, such as a stack's layers. */
  readonly layers: ReadonlyArray<string>;
  readonly question: string;
  readonly explained: string;
}

/** A held fix's report: the issue, the fix, what was checked and where to look. */
const heldReport = (
  held: Omit<Held, "question" | "explained">,
  links: Links,
  patched: boolean,
) => {
  const { fix } = held;

  const checked = [
    ...(fix.evidence === null ? [] : [`**Checked:** ${fix.evidence}`]),
    ...(fix.agent === null ? [] : [`**Agent:** \`${fix.agent}\``]),
  ].join(" · ");

  const where = [
    linksLine(links),
    ...(patched ? ["The patch is attached."] : []),
  ]
    .filter((part) => part !== "")
    .join(" · ");

  return [
    `### ${fix.outcome === "follow-up" ? "Follow-up" : "Ask"}: ${held.heading}`,
    "",
    held.held,
    "",
    ...(held.layers.length === 0 ? [] : [...held.layers, ""]),
    summaryOf(fix),
    "",
    ...(checked === "" ? [] : [checked, ""]),
    ...(where === "" ? [] : [where, ""]),
  ];
};

/**
 * A held fix's message: its report, then the question. The patch goes with
 * it, not in it.
 */
const heldBody = (held: Held, links: Links, patched: boolean) =>
  [
    ...heldReport(held, links, patched),
    ":::question",
    held.question,
    "",
    held.explained,
    "",
    ...choicesOf(held.fix).map((choice) => `- [ ] ${choice}`),
    ":::",
  ].join("\n");

/** What a stack's fix says: one message, with a line for each layer. */
const stackBody = (
  report: Api.ShepherdReport,
  links: Links,
  patched: boolean,
) => {
  const fix = stackFix(report);
  const { pr } = report;
  const setting = settingName[pr.setting];
  const row = fix.row === null ? "" : `"${fix.row}"`;
  const name = stackName(report);
  const agent = fix.agent === null ? "" : ` · \`${fix.agent}\``;

  switch (fix.outcome) {
    case "show":
    case "ship":
    case null:
      return [
        oneLine(
          `${fix.outcome === "show" ? "**Shown** on" : "**Shipped** to"} ${name}${agent}. ${firstLine(fix)}`,
          links,
        ),
        "",
        ...layerLines(report, false),
      ].join("\n");

    case "ask":
    case "follow-up":
      return heldBody(
        {
          fix,
          heading: name,
          held:
            fix.outcome === "follow-up"
              ? `The agent thinks part of what came in belongs outside this stack, so it's left for you to call.`
              : fix.commit === null
                ? `Nothing was changed: ${row} waits for you under ${setting}.`
                : `Held, not pushed: ${row} waits for you under ${setting}, for the whole stack.`,
          layers: fix.commit === null ? [] : layerLines(report, true),
          question:
            fix.outcome === "follow-up"
              ? `What should happen to it on ${name}?`
              : fix.commit === null
                ? `Leave ${name} as the agent says?`
                : `Push this fix to every layer of ${name}?`,
          explained:
            fix.outcome === "follow-up"
              ? "Fix it here sends it back to the next fix to do in this stack. Leave it changes nothing."
              : fix.commit === null
                ? "Agree, change nothing posts the agent's replies on GitHub and changes nothing. Send back gives the next fix your note."
                : "Approve pushes every layer at once, reapplied on any that moved on GitHub since. Send back gives the next fix your note, starting from this one. Drop lets it go.",
        },
        links,
        patched,
      );
  }
};

/**
 * What a fix's message says: one line for what went up, or the held fix and
 * its question. `patched` says whether its patch goes with it.
 */
export const bodyOf = (
  report: Api.ShepherdReport,
  links: Links,
  patched: boolean,
) => {
  if (isStack(report)) return stackBody(report, links, patched);

  const { fix, pr } = report;
  const setting = settingName[pr.setting];
  const row = fix.row === null ? "" : `"${fix.row}"`;
  const agent = fix.agent === null ? "" : ` · \`${fix.agent}\``;

  switch (fix.outcome) {
    case "show":
    case "ship":
    case null:
      return oneLine(
        `${fix.outcome === "show" ? "**Shown** on" : "**Shipped** to"} ${prLink(pr)}${fix.commit === null ? "" : `: ${commitLink(pr, fix.commit)}`}${agent}. ${firstLine(fix)}`,
        links,
      );

    case "ask":
    case "follow-up":
      return heldBody(
        {
          fix,
          heading: prLink(pr),
          held:
            fix.outcome === "follow-up"
              ? `The agent thinks part of what came in belongs outside this pull request, so it's left for you to call.`
              : fix.commit === null
                ? `Nothing was changed: ${row} waits for you under ${setting}.`
                : `Held ${commitLink(pr, fix.commit)}, not pushed: ${row} waits for you under ${setting}.`,
          layers: [],
          question:
            fix.outcome === "follow-up"
              ? `What should happen to it on ${nameOf(pr)}?`
              : fix.commit === null
                ? `Leave ${nameOf(pr)} as the agent says?`
                : `Push this fix to ${nameOf(pr)}?`,
          explained:
            fix.outcome === "follow-up"
              ? "Fix it here sends it back to the next fix to do in this pull request. Leave it changes nothing; opening an issue or a pull request for it is yours to do for now."
              : fix.commit === null
                ? "Agree, change nothing posts the agent's replies on GitHub and changes nothing. Send back gives the next fix your note."
                : "Approve pushes it, merged onto anything pushed since. Send back gives the next fix your note, starting from this one. Drop lets it go.",
        },
        links,
        patched,
      );
  }
};

/**
 * What a held fix says above its guided review: the report (with each layer
 * for a stack), then what the review's Approve and Send feedback do, with
 * Drop on its Shepherd page, as a review has no third verdict.
 */
export const reviewBodyOf = (
  report: Api.ShepherdReport,
  links: Links,
  page: string | null,
) => {
  const stack = isStack(report);
  const fix = stack ? stackFix(report) : report.fix;
  const { pr } = report;
  const row = fix.row === null ? "" : `"${fix.row}"`;

  const drop =
    page === null
      ? "To drop it, use its Shepherd page on the dashboard."
      : `To drop it, use [its Shepherd page](${page}).`;

  const heading = stack ? stackName(report) : prLink(pr);

  const held = stack
    ? `Held, not pushed: ${row} waits for you under ${settingName[pr.setting]}, for the whole stack.`
    : `Held ${fix.commit === null ? "" : `${commitLink(pr, fix.commit)}, `}not pushed: ${row} waits for you under ${settingName[pr.setting]}.`;

  const approve = stack
    ? `Approve pushes every layer of ${heading} at once, reapplied on any that moved on GitHub since.`
    : `Approve pushes it to \`${pr.branch}\` on ${prLink(pr)}, merged onto anything pushed since.`;

  return [
    ...heldReport(
      {
        fix,
        heading,
        held,
        layers: stack ? layerLines(report, true) : [],
      },
      links,
      false,
    ),
    `${approve} Send feedback gives the next fix your notes, starting from this one. ${drop}`,
  ].join("\n");
};

/** Files a stack layer's own commits changed in a fix, for chaptering its review. */
export interface LayerFiles {
  readonly pr: Domain.ShepherdPr;
  readonly files: ReadonlyArray<string>;
}

/**
 * A held fix as a guided review: one chapter for a lone pull request or a
 * stack where one layer changed, or a chapter per changed layer on a stack,
 * covering every file its patch changes once. None for a patch that changes
 * no file.
 */
export const guideOf = (
  report: Api.ShepherdReport,
  patch: string,
  layerFiles: ReadonlyArray<LayerFiles> = [],
) => {
  const stack = isStack(report);
  const fix = stack ? stackFix(report) : report.fix;
  const { pr } = report;

  const files = [
    ...new Set(
      [...patch.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].flatMap(
        ([, file]) => (file === undefined ? [] : [file]),
      ),
    ),
  ];

  if (files.length === 0) return Option.none();

  const fullOverview = [
    summaryOf(fix) || "The agent left no summary.",
    ...(fix.evidence === null ? [] : [`**Checked:** ${fix.evidence}`]),
  ].join("\n\n");

  const title = stack
    ? `Shepherd's held fix on ${stackName(report)}`
    : `Shepherd's held fix on ${nameOf(pr)}${pr.title === null ? "" : `: ${pr.title}`}`;

  const intent = firstLine(fix) || "A fix Shepherd held for you to approve.";

  if (!stack || layerFiles.length === 0)
    return Option.some({
      title,
      intent,
      sections: [
        {
          title: "The fix",
          overview: fullOverview,
          diffs: files.map((file) => ({
            file,
            summary: "Changed by this fix.",
          })),
        },
      ],
      unplacedFiles: [],
    });

  // Place each file in the patch once: in the first layer whose own commits
  // touched it, noting any other layers that touched it too
  const byLayer = new Map<
    string,
    {
      readonly pr: Domain.ShepherdPr;
      readonly diffs: Array<{
        readonly file: string;
        readonly summary: string;
      }>;
    }
  >();

  const rest: Array<{ readonly file: string; readonly summary: string }> = [];

  for (const file of files) {
    const owners = layerFiles.filter((layer) => layer.files.includes(file));
    const first = owners[0];

    if (first === undefined) {
      rest.push({ file, summary: "Changed by this fix." });
      continue;
    }

    const existing = byLayer.get(first.pr.id);
    const entry = existing ?? { pr: first.pr, diffs: [] };

    if (existing === undefined) byLayer.set(first.pr.id, entry);

    entry.diffs.push({
      file,
      summary:
        owners.length === 1
          ? "Changed on this layer."
          : `Changed on ${owners.map(({ pr: owner }) => nameOf(owner)).join(", ")}.`,
    });
  }

  const grouped = [...byLayer.values()];

  if (grouped.length === 0 || (grouped.length === 1 && rest.length === 0)) {
    const only = grouped[0];

    return Option.some({
      title,
      intent,
      sections: [
        {
          title:
            only === undefined
              ? "The fix"
              : `${nameOf(only.pr)} (${only.pr.branch})`,
          overview: fullOverview,
          diffs: files.map((file) => ({
            file,
            summary: "Changed by this fix.",
          })),
        },
      ],
      unplacedFiles: [],
    });
  }

  const sections = [
    ...grouped.map(({ pr: layer, diffs }) => ({
      title: `${nameOf(layer)} (${layer.branch})`,
      overview: `Changes on ${nameOf(layer)} (\`${layer.branch}\`)${layer.title === null ? "" : `: ${layer.title}`}.`,
      diffs,
    })),
    ...(rest.length === 0
      ? []
      : [
          {
            title: "Stack changes",
            overview: "Other files changed across the stack by this fix.",
            diffs: rest,
          },
        ]),
  ];

  return Option.some({
    title,
    intent,
    overview: { text: fullOverview },
    sections,
    unplacedFiles: [],
  });
};

const Answer = Schema.Struct({
  selected: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  other: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/** Your note with an answer, and what you wrote instead of a choice. */
const noteOf = (answer: typeof Answer.Type) =>
  [answer.note, answer.other]
    .flatMap((text) => (text?.trim() ? [text.trim()] : []))
    .join("\n\n");

/** Your answer to a held fix's question as the server takes it, or none. */
export const decisionOf = (
  answer: typeof Answer.Type,
): Option.Option<Api.ShepherdFixAnswer> => {
  const chosen = answer.selected?.[0];
  const note = noteOf(answer);

  switch (chosen) {
    case "Approve":
    case "Agree, change nothing":
      return Option.some({ answer: "approve" });
    case "Send back":
      return Option.some({ answer: "revise", note });
    case "Fix it here":
      return Option.some({
        answer: "revise",
        note: note || "Fix it in this pull request",
      });
    case "Drop":
    case "Leave it":
      return Option.some({ answer: "drop" });
  }

  // A note of your own instead of a choice sends it back with it
  return note === "" ? Option.none() : Option.some({ answer: "revise", note });
};

/**
 * Your verdict on a held fix's guided review as the server takes it, or none:
 * Approve pushes it, and Send feedback sends it back with what your reply
 * says, your comments included.
 */
export const verdictDecisionOf = (
  verdict: string,
  reply: string,
): Option.Option<Api.ShepherdFixAnswer> => {
  switch (verdict) {
    case "approved":
      return Option.some({ answer: "approve" });
    case "changes_requested":
      return Option.some({ answer: "revise", note: reply.trim() });
  }

  return Option.none();
};

/** The choices a stop's question offers. */
export const stopChoices = ["Resume", "Keep stopped"] as const;

/** What a stop's message says, with its question. */
export const stopBody = (stop: Api.ShepherdStop) => {
  const { pr } = stop;

  return [
    `### Stopped: ${prLink(pr)}`,
    "",
    `Shepherd stopped looking after it: ${pr.stopped?.trim() || "no reason given"}`,
    "",
    ":::question",
    `Resume Shepherd on ${nameOf(pr)}?`,
    "",
    "Resume has it take up what came in while it was stopped, and the next fix gets your note. Keep stopped leaves it until you resume it.",
    "",
    ...stopChoices.map((choice) => `- [ ] ${choice}`),
    ":::",
  ].join("\n");
};

/** Your answer to a stop's question as the server takes it, or none. */
export const stopDecisionOf = (
  answer: typeof Answer.Type,
): Option.Option<Api.ShepherdStopAnswer> => {
  const note = noteOf(answer);

  switch (answer.selected?.[0]) {
    case "Resume":
      return Option.some({ resume: true, note });
    case "Keep stopped":
      return Option.some({ resume: false });
  }

  // A note of your own instead of a choice resumes it with the note
  return note === "" ? Option.none() : Option.some({ resume: true, note });
};

/** What a stop's thread is told once your answer was taken, or it resumed elsewhere. */
export const stopSettledText = (
  pr: Domain.ShepherdPr,
  how: "resumed" | "kept" | "elsewhere",
  note: boolean,
) => {
  switch (how) {
    case "resumed":
      return `Resumed: Shepherd is looking after ${prLink(pr)} again${note ? ", and its next fix gets your note" : ""}.`;
    case "kept":
      return `Left stopped: ${prLink(pr)} stays stopped until you resume it.`;
    case "elsewhere":
      return `Resumed elsewhere: Shepherd is looking after ${prLink(pr)} again.`;
  }
};

/** What a held fix's thread is told once your answer was acted on. */
export const settledText = (
  report: Api.ShepherdReport,
  settle: Api.ShepherdSettle,
) => {
  const { pr } = report;

  switch (settle.settled) {
    case "pushed":
      return isStack(report)
        ? [
            `Pushed the stack:`,
            "",
            ...report.layers.flatMap(({ pr: layer }) => {
              const commit = settle.layers?.find(
                (each) => each.pr === layer.id,
              )?.commit;

              return commit == null
                ? []
                : [`- ${prLink(layer)}: ${commitLink(layer, commit)}`];
            }),
          ].join("\n")
        : `Pushed${settle.commit == null ? "" : ` ${commitLink(pr, settle.commit)}`} to ${prLink(pr)}.`;
    case "agreed":
      return `Agreed: nothing changed on ${prLink(pr)}, and its replies went up on GitHub.`;
    case "revised":
      return "Sent back: the next fix takes your note, starting from this one.";
    case "dropped":
      return "Left as it is: nothing was pushed.";
    case "failed":
      return `Couldn't push it: ${settle.note ?? "no reason given"}. Nothing was pushed.`;
  }
};

/** A message to post with the Inbox's `send_message`. */
interface SendMessage {
  readonly project_path: string;
  readonly body: string;
  readonly idempotency_key: string;
  /** A new thread's name and subject, when it isn't a reply. */
  thread?: string;
  subject?: string;
  reply_to?: string;
  attachments?: ReadonlyArray<string>;
  /** Questions of Shepherd's own that no longer apply, `<message>/<question>`. */
  supersedes?: ReadonlyArray<string>;
}

/** A guided review to post with the Inbox's `submit_guide`, routed as a message is. */
interface SubmitGuide extends Omit<SendMessage, "attachments" | "supersedes"> {
  readonly guide: unknown;
  readonly patch: string;
  /** Asks for your verdict: Approve or Send feedback, as a reply. */
  readonly review: boolean;
}

/** A message, and the rest of its thread, to read with `read_thread`. */
interface ReadThread {
  readonly project_path: string;
  readonly message_id: string;
  readonly format: "full";
  readonly include_resolved: boolean;
  readonly limit: number;
}

const inbox = (
  tool: "send_message" | "submit_guide" | "read_thread",
  input: SendMessage | SubmitGuide | ReadThread,
  cwd: string,
) =>
  run("plannotator", ["inbox", "call", tool, JSON.stringify(input)], {
    cwd,
    trusted: "",
  });

const Sent = Schema.fromJsonString(
  Schema.Struct({
    message_id: Schema.String,
    thread_id: Schema.String,
    // A guided review asks nothing
    questions: Schema.optionalKey(
      Schema.Array(Schema.Struct({ key: Schema.String })),
    ),
  }),
);

const Thread = Schema.fromJsonString(
  Schema.Struct({
    thread: Schema.Struct({
      messages: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          body: Schema.optionalKey(Schema.String),
          // Your verdict on a guided review, on the reply that gave it
          review_verdict: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({ of: Schema.String, verdict: Schema.String }),
            ),
          ),
          questions: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                key: Schema.String,
                state: Schema.String,
                answer: Schema.optionalKey(Schema.NullOr(Answer)),
              }),
            ),
          ),
        }),
      ),
    }),
  }),
);

const git = (args: ReadonlyArray<string>, cwd: string) =>
  run("git", args, { cwd, trusted: "" });

/** The fix's own changes, `from..commit`, read where the repository's refs are. */
const diffOf = Effect.fnUntraced(function* (
  fix: Domain.ShepherdFix,
  directory: string,
) {
  if (fix.commit === null) return Option.none<string>();

  const from = fix.from ?? `${fix.commit}^`;

  return Option.some(
    yield* git(["diff", "--stat", "--patch", from, fix.commit], directory),
  );
});

/** Resolve `origin/<branch>` to its commit SHA, or null when missing. */
const originSha = (branch: string | null, directory: string) =>
  branch === null
    ? Effect.succeed(null)
    : git(
        ["rev-parse", "--verify", "--quiet", `origin/${branch}`],
        directory,
      ).pipe(
        Effect.map((sha) => sha.trim()),
        Effect.orElseSucceed(() => null),
      );

/** Whether `ancestor` is already in `descendant`'s history. */
const isAncestor = (ancestor: string, descendant: string, directory: string) =>
  git(["merge-base", "--is-ancestor", ancestor, descendant], directory).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/**
 * A stack's fix as a diff: each layer's own commits from the fix, under its
 * name, leaving out what came from the layer below or its base branch (the
 * trunk, for the bottom one) and what a rebase only copied. None when no
 * layer has a commit of its own.
 */
const stackDiffOf = Effect.fnUntraced(function* (
  report: Api.ShepherdReport,
  directory: string,
) {
  const parts: Array<string> = [];

  for (const [index, { fix, pr }] of report.layers.entries()) {
    if (fix.commit === null || fix.from === null) continue;

    const below = report.layers[index - 1]?.fix;
    const belowTip = below?.commit ?? below?.from ?? null;

    // A rebase onto the trunk brings its new commits in, which aren't the fix
    const base = yield* originSha(pr.base, directory);

    const own = yield* git(
      [
        "log",
        "--patch",
        "--stat",
        "--no-merges",
        "--cherry-pick",
        "--right-only",
        "--format=%h %s",
        `${fix.from}...${fix.commit}`,
        ...[belowTip, base].flatMap((tip) => (tip ? [`^${tip}`] : [])),
      ],
      directory,
    );

    if (own.trim() !== "")
      parts.push(`# ${nameOf(pr)} (${pr.branch})\n\n${own.trimEnd()}`);
  }

  return parts.length === 0
    ? Option.none<string>()
    : Option.some(parts.join("\n\n"));
});

/**
 * A stack's held fix as one unified diff and the files each layer's own
 * commits changed, for its guided review. Uses the highest held layer's diff
 * once every held layer below it is in step, filtering to the fix's own
 * files when the stack moved onto a newer trunk or started out of step.
 */
export const stackReviewDiff = Effect.fnUntraced(function* (
  report: Api.ShepherdReport,
  directory: string,
) {
  const held = report.layers.filter(
    ({ fix }) => fix.commit !== null && !fix.pushed,
  );

  if (held.length === 0)
    return Option.none<{
      readonly patch: string;
      readonly layerFiles: ReadonlyArray<LayerFiles>;
    }>();

  // Every held layer below must sit inside the one above, or the top layer's
  // diff wouldn't carry the whole stack's fix
  for (const [index, layer] of held.entries()) {
    const next = held[index + 1];

    if (
      next !== undefined &&
      layer.fix.commit !== null &&
      next.fix.commit !== null &&
      !(yield* isAncestor(layer.fix.commit, next.fix.commit, directory))
    )
      return Option.none();
  }

  const top = held.at(-1);

  if (top === undefined || top.fix.commit === null) return Option.none();

  const topCommit = top.fix.commit;
  const topFrom = top.fix.from ?? `${topCommit}^`;

  const trunk = yield* originSha(
    report.layers[0]?.pr.base ?? report.pr.base,
    directory,
  );

  const layerFiles: Array<LayerFiles> = [];

  for (const [index, { fix, pr }] of report.layers.entries()) {
    if (fix.commit === null || fix.from === null || fix.pushed) continue;

    const below = report.layers[index - 1]?.fix;
    const belowTip = below?.commit ?? below?.from ?? null;
    const base = yield* originSha(pr.base, directory);

    const excluded = [
      ...new Set(
        [belowTip, base, trunk].flatMap((tip) => (tip ? [`^${tip}`] : [])),
      ),
    ];

    const listed = yield* git(
      [
        "-c",
        "core.quotePath=false",
        "log",
        "--no-merges",
        "--cherry-pick",
        "--right-only",
        "--name-only",
        "--no-renames",
        "--format=",
        `${fix.from}...${fix.commit}`,
        ...excluded,
      ],
      directory,
    ).pipe(Effect.orElseSucceed(() => ""));

    const files = [
      ...new Set(
        listed
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== ""),
      ),
    ];

    if (files.length > 0) layerFiles.push({ pr, files });
  }

  // If the fix itself rebased the stack onto a newer trunk or brought an
  // out-of-step layer up to date, leave out files only the base changed
  let movedBase =
    trunk !== null &&
    (yield* Effect.all([
      git(["merge-base", topFrom, trunk], directory).pipe(
        Effect.map((sha) => sha.trim()),
        Effect.orElseSucceed(() => null),
      ),
      git(["merge-base", topCommit, trunk], directory).pipe(
        Effect.map((sha) => sha.trim()),
        Effect.orElseSucceed(() => null),
      ),
    ]).pipe(
      Effect.map(
        ([oldBase, newBase]) =>
          oldBase !== null && newBase !== null && oldBase !== newBase,
      ),
    ));

  if (!movedBase)
    for (const layer of held.slice(0, -1))
      if (
        layer.fix.from !== null &&
        !(yield* isAncestor(layer.fix.from, topFrom, directory))
      ) {
        movedBase = true;
        break;
      }

  const ownFiles = [...new Set(layerFiles.flatMap((layer) => layer.files))];

  const patch = yield* git(
    [
      "-c",
      "core.quotePath=false",
      "diff",
      topFrom,
      topCommit,
      ...(movedBase && ownFiles.length > 0 ? ["--", ...ownFiles] : []),
    ],
    directory,
  );

  return Option.some({ patch, layerFiles });
});

/** A message about a pull request, and where it may go. */
interface About {
  readonly directory: string;
  /** Its threads, the first that can be written to taking it. */
  readonly threads: ReadonlyArray<string | null>;
  readonly body: string;
  readonly key: string;
  readonly attachments: ReadonlyArray<string>;
  /** A guided review to post instead of a message, with the patch it's over. */
  readonly guide?: {
    readonly guide: unknown;
    readonly patch: string;
    readonly review: boolean;
  };
}

/**
 * Send a message about a pull request in Shepherd's own thread for it, never
 * the thread it was pushed from, which stays the pushing session's. A linked
 * machine's thread can be read from here but not written to, so one that
 * lives on another machine falls through to a new one on this machine.
 * Returns the message, and the thread it replied in, or null when it opened
 * one.
 */
const sendAbout = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  about: About,
) {
  const { directory, body, key } = about;

  const attachments =
    about.attachments.length === 0 ? {} : { attachments: about.attachments };

  const send = (input: SendMessage) =>
    (about.guide === undefined
      ? inbox("send_message", input, directory)
      : inbox("submit_guide", { ...input, ...about.guide }, directory)
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Sent)));

  const reply = (where: string) =>
    send({
      project_path: directory,
      body,
      idempotency_key: key,
      reply_to: where,
      ...attachments,
    }).pipe(
      Effect.map(Option.some),
      Effect.catch((error) =>
        (error instanceof Error ? error.message : String(error)).includes(
          "thread_on_other_machine",
        )
          ? Effect.succeed(Option.none<typeof Sent.Type>())
          : Effect.fail(error),
      ),
    );

  for (const where of new Set(about.threads))
    if (where !== null) {
      const sent = yield* reply(where);

      if (Option.isSome(sent)) return { sent: sent.value, where };
    }

  const sent = yield* send({
    project_path: directory,
    body,
    idempotency_key: `${key}-here`,
    thread: `Shepherd: ${nameOf(pr)}`,
    subject: `Shepherd: ${nameOf(pr)}`,
    ...attachments,
  });

  return { sent, where: null };
});

/**
 * Post a fix's message: a Ship's line, or a Show's line or a held fix's
 * question with its patch attached.
 */
const ask = Effect.fnUntraced(function* (
  report: Api.ShepherdReport,
  {
    directory,
    threads,
    key,
    links,
  }: {
    readonly directory: string;
    readonly threads: ReadonlyArray<string | null>;
    readonly key: string;
    readonly links: Links;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { fix, pr } = report;

  // Ship is one line; what it pushed is on the pull request
  const whole =
    fix.outcome === "ship"
      ? Option.none<string>()
      : yield* (
          isStack(report)
            ? stackDiffOf(report, directory)
            : diffOf(fix, directory)
        ).pipe(Effect.orElseSucceed(() => Option.none<string>()));

  // The Inbox keeps its own copy of an attachment, so this one goes after
  const folder = Option.isSome(whole)
    ? yield* fs.makeTempDirectory({ prefix: "upkeep-shepherd-" })
    : null;

  const patch =
    folder === null ? null : path.join(folder, `${worktreeId(pr)}.patch`);

  if (patch !== null && Option.isSome(whole))
    yield* fs.writeFileString(patch, whole.value);

  return yield* sendAbout(pr, {
    directory,
    threads,
    body: bodyOf(report, links, patch !== null),
    key,
    attachments: patch === null ? [] : [patch],
  }).pipe(
    Effect.ensuring(
      folder === null
        ? Effect.void
        : fs.remove(folder, { recursive: true }).pipe(Effect.ignore),
    ),
  );
});

/**
 * Post a fix's message, and keep where it went. A held fix with a commit, on
 * one pull request or a stack, is a guided review asking for your verdict;
 * the rest are a line, or a question with the patch attached, as is a held
 * fix whose guided review couldn't be posted.
 */
const post = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const stack = isStack(report);
  const fix = stack ? stackFix(report) : report.fix;
  const { pr } = report;
  const label = stack ? stackName(report) : nameOf(pr);
  const directory = yield* Worktrees.directoryOf(pr.repo);
  const held = fix.outcome === "ask" || fix.outcome === "follow-up";

  const links: Links = {
    run: yield* Notify.dashboardPage(`runs/${fix.run}`).pipe(
      Effect.orElseSucceed(() => null),
    ),
  };

  // A stack's goes in the first of its layers' Shepherd threads it can write to
  const threads = [
    pr.reportThread,
    ...report.layers.map(({ pr: layer }) => layer.reportThread),
  ];

  const key = `upkeep-shepherd-${fix.run}-report`;

  // A held fix with a commit is a guided review of its diff
  const guide =
    held && fix.commit !== null
      ? yield* (
          stack
            ? stackReviewDiff(report, directory).pipe(
                Effect.map(
                  Option.flatMap(({ patch, layerFiles }) =>
                    Option.map(guideOf(report, patch, layerFiles), (guide) => ({
                      guide,
                      patch,
                    })),
                  ),
                ),
              )
            : git(
                [
                  "-c",
                  "core.quotePath=false",
                  "diff",
                  fix.from ?? `${fix.commit}^`,
                  fix.commit,
                ],
                directory,
              ).pipe(
                Effect.map((diff) =>
                  Option.map(guideOf(report, diff), (guide) => ({
                    guide,
                    patch: diff,
                  })),
                ),
              )
        ).pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();

  const reviewed = Option.isNone(guide)
    ? Option.none()
    : yield* sendAbout(pr, {
        directory,
        threads,
        body: reviewBodyOf(
          report,
          links,
          yield* Notify.dashboardPage(`shepherd/${pr.id}`).pipe(
            Effect.orElseSucceed(() => null),
          ),
        ),
        key: `${key}-review`,
        attachments: [],
        guide: { ...guide.value, review: true },
      }).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning(
            `Shepherd: couldn't post the guided review of ${label}'s fix, so it asks with the patch attached instead`,
            cause,
          ),
        ),
        Effect.option,
      );

  const { sent, where } = Option.isSome(reviewed)
    ? reviewed.value
    : yield* ask(report, { directory, threads, key, links });

  // A guided review's verdict comes as a reply to it, not a question's answer
  const question = sent.questions?.at(-1);

  yield* client.work.shepherdReported({
    params: { id: fix.run },
    payload: {
      reported:
        question === undefined
          ? sent.message_id
          : `${sent.message_id}/${question.key}`,
      thread: where === null ? sent.thread_id : null,
    },
  });
  yield* Effect.logInfo(
    `Shepherd: reported the ${fix.outcome ?? "fix"} on ${label} in the Inbox`,
  );
});

/**
 * Your answer to a held fix in the Inbox, or none while it waits: your
 * verdict on its guided review, or your answer to its question, asked at
 * `<message>/<question>`.
 */
const readAnswer = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const { pr, fix } = report;
  const [message = "", key = ""] = (fix.reported ?? "").split("/");

  if (key !== "")
    return Option.flatMap(yield* answerTo(pr, fix.reported), decisionOf);

  if (message === "") return Option.none<Api.ShepherdFixAnswer>();

  // The latest verdict stands, as you can review it again
  const verdict = (yield* readThread(pr, message)).thread.messages.findLast(
    (each) => each.review_verdict?.of === message,
  );

  return verdict?.review_verdict == null
    ? Option.none<Api.ShepherdFixAnswer>()
    : verdictDecisionOf(verdict.review_verdict.verdict, verdict.body ?? "");
});

/** A message about a pull request, and the rest of its thread, as the Inbox has them. */
const readThread = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  message: string,
) {
  const directory = yield* Worktrees.directoryOf(pr.repo);

  return yield* inbox(
    "read_thread",
    {
      project_path: directory,
      message_id: message,
      format: "full",
      include_resolved: true,
      limit: 20,
    },
    directory,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Thread)));
});

/**
 * Your answer to one of Shepherd's questions about a pull request, asked at
 * `<message>/<question>`, or none while it waits.
 */
const answerTo = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  asked: string | null,
) {
  const [message = "", key = ""] = (asked ?? "").split("/");

  if (message === "" || key === "") return Option.none<typeof Answer.Type>();

  const read = yield* readThread(pr, message);

  const question = read.thread.messages
    .find(({ id }) => id === message)
    ?.questions?.find((asked) => asked.key === key);

  if (question?.state !== "sent" || question.answer == null)
    return Option.none<typeof Answer.Type>();

  return Option.some(question.answer);
});

/** Remove the ref a held fix was kept by, once it's pushed or dropped. */
const forget = (report: Api.ShepherdReport) =>
  Effect.gen(function* () {
    const { pr } = report;
    const directory = yield* Worktrees.directoryOf(pr.repo);

    // A stack's layers are all kept under the pull request it was claimed for
    for (const { fix } of report.layers)
      if (fix.commit !== null)
        yield* git(
          [
            "update-ref",
            "-d",
            `refs/upkeep/shepherd/${worktreeId(pr)}/${fix.commit}`,
          ],
          directory,
        ).pipe(Effect.ignore);
  }).pipe(Effect.ignore);

/**
 * Approve a stack's held fix: push every layer it changed in one atomic
 * push, each leased on the commit the fix started from, so a layer that moved
 * on GitHub since is never overwritten and nothing goes up unless all of it
 * does. Then say on GitHub what the fix says, on each pull request.
 */
const approveStack = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const { pr } = report;

  const say = Effect.forEach(
    report.layers,
    (layer) => Talk.perform(layer.pr, layer.events, layer.fix.talk),
    { discard: true },
  );

  const changed = report.layers.flatMap(({ fix: each, pr: layer }) =>
    each.commit === null
      ? []
      : [{ pr: layer, commit: each.commit, from: each.from }],
  );

  if (changed.length === 0) {
    yield* say;

    return { settled: "agreed", talked: true } as const;
  }

  for (const { pr: layer } of changed) {
    const full = yield* PullRequests.glance(layer.repo, layer.number ?? 0);

    if (full.state !== "OPEN")
      return {
        settled: "failed",
        note: `${nameOf(layer)} ${full.state === "MERGED" ? "merged" : "closed"} first`,
      } as const;
  }

  const directory = yield* Worktrees.directoryOf(pr.repo);

  const pushed = yield* git(
    [
      "push",
      "--quiet",
      "--atomic",
      ...changed.map(
        ({ pr: layer, from }) =>
          `--force-with-lease=refs/heads/${layer.branch}${from === null ? "" : `:${from}`}`,
      ),
      "origin",
      ...changed.map(
        ({ pr: layer, commit }) => `${commit}:refs/heads/${layer.branch}`,
      ),
    ],
    directory,
  ).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

  if (pushed) {
    yield* say;

    return {
      settled: "pushed",
      commit:
        changed.find(({ pr: layer }) => layer.id === pr.id)?.commit ?? null,
      talked: true,
      layers: changed.map(({ pr: layer, commit }) => ({
        pr: layer.id,
        commit,
      })),
    } as const;
  }

  // A layer moved on GitHub since: the fix goes on the stack as it is now
  const moved = yield* reapplyStack(report, changed).pipe(
    Effect.catchTag("NotReapplied", Effect.succeed),
  );

  if (moved instanceof NotReapplied)
    return { settled: "failed", note: moved.note } as const;

  yield* say;

  return {
    settled: "pushed",
    commit: moved.get(pr.branch) ?? null,
    note: "A layer moved on GitHub since the fix, so it was reapplied on the new tips, which keeps what it does",
    talked: true,
    layers: changed.map(({ pr: layer }) => ({
      pr: layer.id,
      commit: moved.get(layer.branch) ?? null,
    })),
  } as const;
});

/** A held fix that couldn't go on its branch's new tip, and why. */
class NotReapplied extends Schema.TaggedError<NotReapplied>()("NotReapplied", {
  note: Schema.String,
}) {}

/** Why reapplying a held fix on a branch's new tip didn't go up. */
const notReapplied = (cause: unknown) =>
  cause instanceof NotReapplied
    ? cause
    : new NotReapplied({
        note:
          cause instanceof PushRefused
            ? "a layer moved on GitHub again while the fix was reapplied, so nothing was pushed; approve it again or send it back"
            : `the fix no longer applies on the new tip (${cause instanceof Error ? (cause.message.split("\n")[0] ?? "") : String(cause)}); send it back to have it redone`,
      });

/**
 * Reapply a stack's held fix on its layers as GitHub has them now, bottom
 * first, bring the layers above each into step, and push the stack in one
 * go, unless reapplying it changed what a layer's fix does, judged by code.
 * Gives each layer's new tip by branch.
 */
const reapplyStack = Effect.fnUntraced(function* (
  report: Api.ShepherdReport,
  changed: ReadonlyArray<{
    readonly pr: Domain.ShepherdPr;
    readonly commit: string;
    readonly from: string | null;
  }>,
) {
  const { pr } = report;

  const { options } = yield* PullRequests.read(pr.repo, pr.number ?? 0).pipe(
    Effect.flatMap((full) => prepare(pr, full)),
    Effect.mapError(notReapplied),
  );

  const branches = report.layers.map((layer) => layer.pr.branch);

  return yield* Effect.gen(function* () {
    yield* detach(options);

    for (const branch of branches) yield* matchOrigin(branch, options);

    const before = yield* localTips(branches, options);

    for (const { pr: layer, commit, from } of changed) {
      const put = yield* carry(layer.branch, commit, [], options);

      if (put.how === "reapplied" && from !== null) {
        const files = yield* judge(
          { base: from, tip: commit },
          { base: put.onto, tip: put.made },
          options,
        );

        if (files.length > 0)
          return yield* new NotReapplied({
            note: `a layer moved on GitHub since the fix, and reapplying it on ${nameOf(layer)} would change what ${files.join(", ")} do, so nothing was pushed; send it back to have it redone`,
          });
      }
    }

    const restacked = yield* restack(branches, null, before, options);

    if (Restacked.$is("Paused")(restacked)) {
      yield* abort(options);

      return yield* new NotReapplied({
        note: `a layer moved on GitHub since the fix, and ${restacked.branch} no longer rebases cleanly onto it, so nothing was pushed; send it back to have it redone`,
      });
    }

    yield* pushStack(branches, options);

    return yield* localTips(branches, options);
  }).pipe(Effect.mapError(notReapplied), Effect.ensuring(detach(options)));
});

/**
 * Put a stacked pull request's held fix on its branch as GitHub has it now,
 * reapplied when the branch moved since, as a merge would break the stack's
 * straight line, and push it, unless reapplying it changed what the fix
 * does, judged by code. The layers above follow in the next fix.
 */
const reapplyLayer = Effect.fnUntraced(function* (
  full: PullRequests.Full,
  commit: string,
  from: string | null,
  options: { readonly cwd: string; readonly trusted: string },
) {
  return yield* Effect.gen(function* () {
    yield* detach(options);
    yield* matchOrigin(full.branch, options);
    yield* git(
      [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${full.base}:refs/remotes/origin/${full.base}`,
      ],
      options.cwd,
    );

    const put = yield* carry(
      full.branch,
      commit,
      [`origin/${full.base}`],
      options,
    );

    if (put.how === "reapplied" && from !== null) {
      const files = yield* judge(
        { base: from, tip: commit },
        { base: put.onto, tip: put.made },
        options,
      );

      if (files.length > 0)
        return yield* new NotReapplied({
          note: `the branch moved on GitHub since the fix, and reapplying it would change what ${files.join(", ")} do, so nothing was pushed; send it back to have it redone`,
        });
    }

    yield* pushStack([full.branch], options);

    return put;
  }).pipe(Effect.mapError(notReapplied), Effect.ensuring(detach(options)));
});

/**
 * Approve: merge the held commit onto the branch's tip in the pull
 * request's worktree and push it, then say on GitHub what the fix says. One
 * that changed nothing, such as turning a comment down, only says it.
 * Returns what came of it.
 */
const approve = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const { fix, pr, events } = report;

  if (pr.number === null)
    return { settled: "failed", note: "it has no pull request" } as const;

  if (fix.commit === null) {
    yield* Talk.perform(pr, events, fix.talk);

    return { settled: "agreed", talked: true } as const;
  }

  const full = yield* PullRequests.read(pr.repo, pr.number);

  if (full.state !== "OPEN")
    return {
      settled: "failed",
      note: `${nameOf(pr)} ${full.state === "MERGED" ? "merged" : "closed"} first`,
    } as const;

  const { options, target } = yield* prepare(pr, full);

  const stack = yield* PullRequests.stackOf(pr.repo, full).pipe(
    Effect.orElseSucceed(() => PullRequests.alone(full)),
  );

  // A merge would break a stack's straight line, so it's reapplied instead
  if (!full.fork && stack.layers.length > 1) {
    const put = yield* reapplyLayer(
      full,
      fix.commit,
      fix.from ?? null,
      options,
    ).pipe(Effect.catchTag("NotReapplied", Effect.succeed));

    if (put instanceof NotReapplied)
      return { settled: "failed", note: put.note } as const;

    yield* Talk.perform(pr, events, fix.talk);

    return {
      settled: "pushed",
      commit: put.made,
      note:
        put.how === "reapplied"
          ? "The branch moved on GitHub since the fix, so it was reapplied on the new tip, which keeps what it does"
          : null,
      talked: true,
    } as const;
  }

  const refused = yield* mergeHeld(fix.commit, options);

  if (Option.isSome(refused))
    return {
      settled: "failed",
      note: `the branch moved on and the fix no longer applies (${refused.value.split("\n")[0] ?? ""}); send it back to have it redone`,
    } as const;

  yield* push(target, options);

  const head = (yield* run("git", ["rev-parse", "HEAD"], options)).trim();

  yield* Talk.perform(pr, events, fix.talk);

  return { settled: "pushed", commit: head, talked: true } as const;
});

/** What came of an approval as the server takes it, whichever way it went. */
const settling = <E, R>(
  approving: Effect.Effect<Api.ShepherdSettle, E, R>,
): Effect.Effect<Api.ShepherdSettle, E, R> => approving;

/** Act on your answer to a held fix, then say what came of it where it was asked. */
const act = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const { fix, pr } = report;

  const settle: Api.ShepherdSettle =
    fix.answer === "approve"
      ? yield* settling(
          isStack(report) ? approveStack(report) : approve(report),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed({
              settled: "failed" as const,
              note: reason(cause),
            }),
          ),
        )
      : { settled: fix.answer === "revise" ? "revised" : "dropped" };

  if (settle.settled !== "revised" && settle.settled !== "failed")
    yield* forget(report);

  yield* client.work.shepherdSettle({
    params: { id: fix.run },
    payload: settle,
  });
  yield* Effect.logInfo(
    `Shepherd: the held fix on ${nameOf(pr)} ${settle.settled}${settle.note == null ? "" : `: ${settle.note}`}`,
  );

  const [message = ""] = (fix.reported ?? "").split("/");

  if (message === "") return;

  const directory = yield* Worktrees.directoryOf(pr.repo);

  yield* inbox(
    "send_message",
    {
      project_path: directory,
      reply_to: message,
      body: settledText(report, settle),
      idempotency_key: `upkeep-shepherd-${fix.run}-${settle.settled}`,
    },
    directory,
  );
});

/** One report: post it, pick up its answer, or act on the answer. */
const handle = Effect.fnUntraced(function* (report: Api.ShepherdReport) {
  const client = yield* Client;
  const { fix, pr } = report;

  // An answer from the dashboard can come before the question is posted
  if (fix.answer !== null) {
    // Approving waits for a fix under way on the same worktree or stack
    if (
      fix.answer === "approve" &&
      [pr, ...report.layers.map((layer) => layer.pr)].some(
        (each) => each.state === "fixing",
      )
    )
      return;

    return yield* act(report);
  }

  if (fix.reported === null) return yield* post(report);

  const answer = yield* readAnswer(report);

  if (Option.isNone(answer)) return;

  yield* client.work.shepherdFixAnswer({
    params: { id: fix.run },
    payload: answer.value,
  });
  yield* Effect.logInfo(
    `Shepherd: you answered ${answer.value.answer} for the held fix on ${nameOf(pr)}`,
  );
});

/**
 * One stop of this worker's fixes: ask you whether to resume it, pick up
 * your answer, or say it was resumed elsewhere since it asked.
 */
const handleStop = Effect.fnUntraced(function* (stop: Api.ShepherdStop) {
  const client = yield* Client;
  const { pr, asked } = stop;
  const directory = yield* Worktrees.directoryOf(pr.repo);
  const [message = ""] = (asked ?? "").split("/");

  const tell = (body: string, key: string, supersedes: ReadonlyArray<string>) =>
    inbox(
      "send_message",
      {
        project_path: directory,
        reply_to: message,
        body,
        idempotency_key: `upkeep-shepherd-stop-${pr.id}-${stop.at}-${key}`,
        supersedes,
      },
      directory,
    );

  if (pr.state !== "stopped") {
    // Its question no longer applies, so it stops waiting on you
    if (asked !== null)
      yield* tell(stopSettledText(pr, "elsewhere", false), "elsewhere", [
        asked,
      ]);

    yield* client.work.shepherdStopAnswer({
      params: { id: pr.id },
      payload: { resume: false },
    });

    return;
  }

  if (asked === null) {
    const { sent, where } = yield* sendAbout(pr, {
      directory,
      threads: [pr.reportThread],
      body: stopBody(stop),
      key: `upkeep-shepherd-stop-${pr.id}-${stop.at}`,
      attachments: [],
    });

    const question = sent.questions?.at(-1);

    yield* client.work.shepherdStopAsked({
      params: { id: pr.id },
      payload: {
        asked:
          question === undefined
            ? sent.message_id
            : `${sent.message_id}/${question.key}`,
        thread: where === null ? sent.thread_id : null,
      },
    });

    return yield* Effect.logInfo(
      `Shepherd: asked you in the Inbox whether to resume ${nameOf(pr)}`,
    );
  }

  const answer = Option.flatMap(yield* answerTo(pr, asked), stopDecisionOf);

  if (Option.isNone(answer)) return;

  const given = answer.value;

  const { taken } = yield* client.work.shepherdStopAnswer({
    params: { id: pr.id },
    payload: given,
  });

  if (taken)
    yield* tell(
      stopSettledText(
        pr,
        given.resume ? "resumed" : "kept",
        (given.note ?? "") !== "",
      ),
      given.resume ? "resumed" : "kept",
      [],
    );

  yield* Effect.logInfo(
    `Shepherd: you answered ${given.resume ? "resume" : "keep stopped"} for ${nameOf(pr)}`,
  );
});

/** How long one let go of waits for its own thread before it's told elsewhere. */
const ownThreadFor = 10 * 60 * 1000;

/** What a merged or closed pull request's message says, in a line. */
export const endedText = (ended: Api.ShepherdEnded) =>
  `${ended.merged ? "**Merged**" : "**Closed** without merging"}: [${ended.repo}#${ended.number}](https://github.com/${ended.repo}/pull/${ended.number})${ended.title === null ? "" : ` ${ended.title}`}. Shepherd has let it go.`;

/**
 * Tell one pull request Shepherd let go of in the Inbox, then archive the
 * threads: Shepherd's own and the one it was pushed from, those on this
 * machine. Every worker tries, and the one whose threads they are takes it.
 * One no worker could tell in its threads within 10 minutes, or with none,
 * goes in the merges thread here instead.
 */
const tellEnded = Effect.fnUntraced(function* (ended: Api.ShepherdEnded) {
  const client = yield* Client;
  const settings = yield* Settings.load();
  const project = InboxTell.projectOf(settings);

  const directory = yield* Worktrees.directoryOf(ended.repo).pipe(
    Effect.orElseSucceed(() => project),
  );

  const body = endedText(ended);
  let told = false;

  for (const thread of new Set([ended.reportThread, ended.thread])) {
    if (thread === null) continue;

    const key = `upkeep-shepherd-ended-${ended.id}`;

    told =
      (yield* InboxTell.sendAndArchive({
        project_path: directory,
        reply_to: thread,
        body,
        idempotency_key: thread === ended.thread ? key : `${key}-shepherd`,
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )) || told;
  }

  if (told) {
    yield* client.work.shepherdEndedTake({ params: { id: ended.id } });

    return yield* Effect.logInfo(
      `Shepherd: told you ${ended.repo}#${ended.number} ${ended.merged ? "merged" : "closed"}, in its threads, and archived them`,
    );
  }

  const now = yield* Clock.currentTimeMillis;
  const own = ended.thread !== null || ended.reportThread !== null;

  if (own && now - ended.at < ownThreadFor) return;

  const { taken } = yield* client.work.shepherdEndedTake({
    params: { id: ended.id },
  });

  if (!taken) return;

  yield* InboxTell.sendAndArchive({
    project_path: project,
    thread: InboxTell.mergedThread,
    subject: InboxTell.mergedThread,
    body,
    idempotency_key: `upkeep-shepherd-ended-${ended.id}`,
  });
  yield* Effect.logInfo(
    `Shepherd: told you ${ended.repo}#${ended.number} ${ended.merged ? "merged" : "closed"}, in the merges thread, and archived it`,
  );
});

/** Follow this worker's Shepherd fixes in the Inbox, until it stops. */
export const follow = Effect.gen(function* () {
  const client = yield* Client;

  const check = Effect.gen(function* () {
    for (const report of yield* client.work.shepherdReports())
      yield* handle(report).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't report or act on Shepherd's fix ${report.fix.run} on ${nameOf(report.pr)}: ${reason(cause)}`,
          ),
        ),
      );

    for (const stop of yield* client.work.shepherdStops())
      yield* handleStop(stop).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't ask about or act on Shepherd's stop on ${nameOf(stop.pr)}: ${reason(cause)}`,
          ),
        ),
      );

    for (const ended of yield* client.work.shepherdEnded())
      yield* tellEnded(ended).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't tell you ${ended.repo}#${ended.number} ended: ${reason(cause)}`,
          ),
        ),
      );
  }).pipe(
    // Outside any run, what the checkout logs goes in the worker's own log
    Effect.provide(RunLog.worker),
    Effect.catchCause((cause) =>
      Effect.logWarning(
        `Couldn't read Shepherd's fixes to report: ${reason(cause)}`,
      ),
    ),
  );

  yield* check.pipe(Effect.repeat(Schedule.spaced("1 minute")));
});
