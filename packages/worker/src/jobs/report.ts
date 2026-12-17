/**
 * The report job: runs a configured Upkeep report — either structured static
 * code, dependency, GitHub and check scanners or an OpenCode agent
 * investigation — saves the entry for `/reports/:id` and posts a summary with
 * a dashboard link to the Plannotator Inbox.
 */
import { type Domain, type Reports } from "@upkeep/api";
import { renderReportHtml, reportFileName } from "@upkeep/report-page";
import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { homedir, tmpdir } from "node:os";
import { run as exec } from "../Command";
import { reason } from "../Failure";
import * as InboxTell from "../InboxTell";
import { ask } from "../JobSessions";
import * as Notify from "../Notify";
import { Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import * as Worktrees from "../Worktrees";
import * as Scan from "../reports/scan";
import { createSession, lastWords, type Model } from "./agent";
import { sideBySide, work } from "./worktree-agent";

const FIRST_RUN_DAYS = 7;

const DEFAULT_AGENT_MINUTES = 20;

const parseModelSpec = (spec: string | null): Model | null => {
  if (spec === null || spec.trim() === "") return null;

  const [model, variant] = spec.trim().split("#");

  if (model === undefined || model === "") return null;

  return variant !== undefined && variant !== ""
    ? { model, variant }
    : { model };
};

const expandHome = (value: string) =>
  value === "~"
    ? homedir()
    : value.startsWith("~/")
      ? `${homedir()}/${value.slice(2)}`
      : value;

const pullRequestsByPath = (
  github: ReadonlyArray<Scan.GithubResult>,
  codeId: string,
): Map<string, Array<number>> => {
  const byPath = new Map<string, Array<number>>();

  for (const result of github) {
    if (result.section.filesFor !== codeId) continue;

    for (const item of result.items) {
      for (const file of item.files) {
        const list = byPath.get(file) ?? [];

        list.push(item.number);
        byPath.set(file, list);
      }
    }
  }

  return byPath;
};

const checkoutKey = (repository: string, branch: string) =>
  `${repository}@${branch}`;

const decodeSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Scan.RunSnapshot),
);

/** Short 3-sentence "What changed" summary via OpenCode, when changes exist. */
const summariseStructured = Effect.fn("report.summariseStructured")(function* (
  title: string,
  results: ReadonlyArray<Scan.SectionResult>,
  changes: Scan.RunChanges,
  opencode: string,
  agent: Model | null,
) {
  if (changes === undefined || agent === null) return null;

  const facts = Scan.changeFacts(results, changes);

  if (facts.length === 0) return null;

  const prompt = [
    `Summarise what changed in the "${title}" report in at most 3 short, plain sentences in UK English.`,
    "Use only the facts below. Mention concrete counts and key movements. Never use em-dashes or en-dashes.",
    "",
    JSON.stringify(facts, null, 2),
  ].join("\n");

  const args = [
    "--model",
    agent.model,
    ...(agent.variant !== undefined ? ["--variant", agent.variant] : []),
    prompt,
  ];

  const text = yield* ask(opencode, `Upkeep report summary: ${title}`, args, {
    cwd: tmpdir(),
    trusted: tmpdir(),
  }).pipe(
    Effect.map((out) =>
      out
        .trim()
        .replace(/\s*[—–]\s*/g, ", ")
        .replace(/\s+/g, " "),
    ),
    Effect.catchCause((cause) =>
      RunLog.warn(`Couldn't generate report summary: ${reason(cause)}`).pipe(
        Effect.as(""),
      ),
    ),
  );

  if (text === "") return null;

  const modelName =
    agent.variant !== undefined
      ? `${agent.model}#${agent.variant}`
      : agent.model;

  return { text, model: modelName };
});

/** Run a structured scanner report: checkouts, GitHub/code/checks/dependencies, diff & summary. */
const runStructured = Effect.fn("report.structured")(function* (
  definition: Reports.ReportDefinition,
  last: Reports.WorkerReportLast | null,
  settings: Settings.Settings,
  opencode: string,
  dashboardUrl: string | null,
) {
  const now = yield* Clock.currentTimeMillis;
  const iso = new Date(now).toISOString();
  const date = iso.slice(0, 10);

  const since =
    last !== null
      ? new Date(last.at).toISOString()
      : new Date(now - FIRST_RUN_DAYS * 24 * 60 * 60 * 1000).toISOString();

  const lastSnapshot =
    last?.snapshot !== null && last?.snapshot !== undefined
      ? Option.getOrUndefined(
          yield* decodeSnapshot(last.snapshot).pipe(Effect.option),
        )
      : undefined;

  const repositories = new Map<string, readonly [string, string]>();

  for (const section of definition.sections) {
    if (section.type === "code" || section.type === "checks") {
      repositories.set(checkoutKey(section.repository, section.branch), [
        section.repository,
        section.branch,
      ]);
    }
  }

  const own = yield* Worktrees.forAgent("report", true);
  const folder = own.folder;

  return yield* Effect.gen(function* () {
    const checkouts = new Map<string, Scan.ReportCheckout>();

    for (const [key, [repository, branch]] of repositories) {
      yield* RunLog.info(`Checking out ${repository}@${branch}`);

      const dir = yield* Worktrees.checkout(
        repository,
        branch,
        own.place(repository),
      );

      const commit = (yield* exec("git", ["rev-parse", "--short=10", "HEAD"], {
        cwd: dir,
        trusted: dir,
      })).trim();

      checkouts.set(key, { repository, branch, path: dir, commit });
    }

    const decisionModel = settings.heal?.decisions;

    const githubResults: Array<Scan.GithubResult> = [];

    for (const section of definition.sections) {
      if (section.type !== "github") continue;

      yield* RunLog.info(`Searching GitHub: ${section.title}`);
      githubResults.push(
        yield* Scan.runGithubSection(section, {
          since,
          decisionModel,
          opencode,
        }),
      );
    }

    const githubById = new Map(githubResults.map((r) => [r.section.id, r]));

    const codeById = new Map<
      string,
      { result: Scan.CodeResult; path: string }
    >();

    const results: Array<Scan.SectionResult> = [];

    for (const section of definition.sections) {
      if (section.type === "github") {
        const found = githubById.get(section.id);

        if (found !== undefined) results.push(found);
      } else if (section.type === "code") {
        const checkout = checkouts.get(
          checkoutKey(section.repository, section.branch),
        );

        if (checkout === undefined) continue;

        yield* RunLog.info(`Scanning ${section.title}`);

        const result = yield* Scan.runCodeSection(
          section,
          checkout,
          pullRequestsByPath(githubResults, section.id),
        );

        codeById.set(section.id, { result, path: checkout.path });
        results.push(result);
      } else if (section.type === "checks") {
        const checkout = checkouts.get(
          checkoutKey(section.repository, section.branch),
        );

        if (checkout === undefined) continue;

        yield* RunLog.info(`Checking ${section.title}`);
        results.push(yield* Scan.runChecksSection(section, checkout));
      } else {
        // dependencies run after code sections; handle in second pass below
      }
    }

    // Preserve declared section order including dependencies sections
    const ordered: Array<Scan.SectionResult> = [];
    const byId = new Map(results.map((r) => [r.section.id, r]));

    for (const section of definition.sections) {
      if (section.type === "dependencies") {
        const source = codeById.get(section.of);

        if (source === undefined) continue;

        yield* RunLog.info(`Tracing ${section.title}`);
        ordered.push(
          yield* Scan.runDependenciesSection(
            section,
            source.result,
            source.path,
          ),
        );
      } else {
        const found = byId.get(section.id);

        if (found !== undefined) ordered.push(found);
      }
    }

    const snapshot: Scan.RunSnapshot = {
      at: iso,
      sections: Object.fromEntries(
        ordered.map((r) => [r.section.id, Scan.sectionSnapshot(r)]),
      ),
    };

    const changes = Scan.compareRuns(lastSnapshot, snapshot);

    const agentModel =
      parseModelSpec(definition.model) ??
      settings.reports?.agent ??
      settings.heal?.agents?.[0] ??
      null;

    const aiSummary = definition.summary
      ? yield* summariseStructured(
          definition.title,
          ordered,
          changes,
          opencode,
          agentModel,
        )
      : null;

    const line = Scan.headline(ordered, changes);

    const markdown = Scan.renderStructuredMarkdown({
      title: definition.title,
      results: ordered,
      changes,
      summary: aiSummary?.text ?? null,
      dashboardUrl,
    });

    const data: Scan.StructuredReportData = {
      version: 1,
      date,
      checkouts: [...checkouts.values()].map(
        ({ repository, branch, commit }) => ({
          repository,
          branch,
          commit,
        }),
      ),
      results: ordered,
      changes,
    };

    return {
      at: now,
      date,
      headline: line,
      summary: aiSummary?.text ?? null,
      summaryModel: aiSummary?.model ?? null,
      markdown,
      data: JSON.stringify(data),
      snapshot: JSON.stringify(snapshot),
    };
  }).pipe(
    Effect.ensuring(
      folder !== undefined ? Worktrees.discard(folder) : Effect.void,
    ),
  );
});

const extractHeadline = (markdown: string, fallback: string) => {
  const lines = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  for (const line of lines) {
    const match = /^headline:\s*(.+)$/i.exec(line);

    if (match?.[1] !== undefined) return match[1].trim().slice(0, 200);
  }

  const first = lines
    .find((line) => !line.startsWith("#") && !line.startsWith("---"))
    ?.replace(/[*_`]/g, "");

  return (first ?? fallback).slice(0, 200);
};

/** Run an OpenCode agent-driven report across zero or more repositories. */
const runAgent = Effect.fn("report.agent")(function* (
  definition: Reports.ReportDefinition,
  last: Reports.WorkerReportLast | null,
  settings: Settings.Settings,
  opencode: string,
  dashboardUrl: string | null,
) {
  const now = yield* Clock.currentTimeMillis;
  const date = new Date(now).toISOString().slice(0, 10);

  const agentModel =
    parseModelSpec(definition.model) ??
    settings.reports?.agent ??
    settings.heal?.agents?.[0] ??
    null;

  const minutes = settings.reports?.sessionMinutes ?? DEFAULT_AGENT_MINUTES;

  const runIn = Effect.fnUntraced(function* (
    cwd: string,
    trusted: string,
    checkedOut: ReadonlyArray<string>,
  ) {
    const options = { cwd, trusted };
    const title = `Upkeep report: ${definition.title}`;

    const session = yield* createSession(opencode, agentModel, options, {
      title,
    });

    const prompt = [
      `You are writing the Upkeep report "${definition.title}" (${date}).`,
      ...(definition.description !== null
        ? [`Description: ${definition.description}`]
        : []),
      ...(checkedOut.length > 0
        ? [`Checked-out repositories in this folder: ${checkedOut.join(", ")}.`]
        : []),
      "",
      "Task:",
      definition.prompt ?? "",
      "",
      ...(last !== null
        ? [
            `Previous run (${new Date(last.at).toISOString().slice(0, 10)}):`,
            `Headline: ${last.headline}`,
            "",
            last.markdown.slice(0, 4000),
            "",
            "Highlight clearly what changed since the previous run.",
          ]
        : ["This is the first run of this report."]),
      "",
      "Output rules:",
      "- Write a clear, concise Markdown report with no em-dashes or en-dashes.",
      "- Start your final message with `Headline: <one short sentence summarizing the outcome>`.",
      "- Follow with short findings, Markdown tables where helpful, and folded `<details>` sections for long lists.",
      "- Do not edit repository files or commit anything.",
    ].join("\n");

    yield* work(opencode, session, title, prompt, minutes, options);

    const said = yield* lastWords(opencode, session, options);
    const body = (said ?? "").trim();
    const line = extractHeadline(body, `${definition.title} (${date})`);

    const cleaned = body.replace(/^headline:\s*[^\n]*\n*/i, "").trim();

    const markdown =
      dashboardUrl !== null
        ? `${cleaned}\n\n[Open full report in Upkeep](${dashboardUrl})`
        : cleaned;

    const modelName =
      agentModel === null
        ? null
        : agentModel.variant !== undefined
          ? `${agentModel.model}#${agentModel.variant}`
          : agentModel.model;

    return {
      at: now,
      date,
      headline: line,
      summary: line,
      summaryModel: modelName,
      markdown,
      data: null,
      snapshot: null,
    };
  });

  if (definition.repos.length === 0) {
    return yield* runIn(tmpdir(), tmpdir(), []);
  }

  const workspace = yield* sideBySide("report");

  return yield* Effect.gen(function* () {
    const checkedOut: Array<string> = [];

    for (const repo of definition.repos) {
      yield* RunLog.info(`Checking out ${repo}`);
      yield* workspace.checkout(repo);
      checkedOut.push(repo);
    }

    return yield* runIn(workspace.folder, workspace.trusted, checkedOut);
  }).pipe(Effect.ensuring(Worktrees.discard(workspace.folder)));
});

/** The outcome of a run, as far as the page and the Inbox message need it. */
interface Outcome {
  readonly at: number;
  readonly date: string;
  readonly summary: string | null;
  readonly summaryModel: string | null;
  readonly markdown: string;
  readonly data: string | null;
}

/**
 * The run's standalone page, written under the worker's state folder, not a
 * scratch one, so the file the Inbox message points at is still there when
 * the person opens it. Returns its absolute path.
 */
export const writePage = Effect.fn("report.writePage")(function* (
  definition: Reports.ReportDefinition,
  outcome: Outcome,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  const folder = path.join(stateHome, "upkeep", "reports", definition.id);

  const file = path.join(
    folder,
    reportFileName(definition.id, outcome.at, "html"),
  );

  yield* fs.makeDirectory(folder, { recursive: true });
  yield* fs.writeFileString(
    file,
    renderReportHtml({
      title: definition.title,
      description: definition.description,
      date: outcome.date,
      summary: outcome.summary,
      summaryModel: outcome.summaryModel,
      markdown: outcome.markdown,
      data: outcome.data,
    }),
  );

  return file;
});

/** Run one report command from the server, save its entry and post to the Inbox. */
export const report = Effect.fn("job.report")(function* (
  command: Domain.Command | null,
) {
  if (command === null || command.kind !== "report") {
    return yield* Effect.fail("The report job needs a report command");
  }

  const reporter = yield* Reporter;
  const settings = yield* Settings.load();
  const opencode = settings.heal?.opencode ?? "opencode2";
  const { definition, last } = yield* reporter.reportContext(command.reportId);

  const dashboardUrl = yield* Notify.dashboardPage(
    `reports/${encodeURIComponent(definition.id)}`,
  ).pipe(Effect.catchCause(() => Effect.succeed(null)));

  yield* RunLog.info(`Running ${definition.kind} report "${definition.title}"`);

  const outcome =
    definition.kind === "structured"
      ? yield* runStructured(definition, last, settings, opencode, dashboardUrl)
      : yield* runAgent(definition, last, settings, opencode, dashboardUrl);

  let inboxThread: string | null = null;
  let inboxMessage: string | null = null;

  if (definition.inbox.enabled) {
    const project =
      definition.inbox.project !== null &&
      definition.inbox.project !== undefined &&
      definition.inbox.project.trim() !== ""
        ? expandHome(definition.inbox.project.trim())
        : InboxTell.projectOf(settings);

    const thread =
      definition.inbox.thread !== null &&
      definition.inbox.thread !== undefined &&
      definition.inbox.thread.trim() !== ""
        ? definition.inbox.thread.trim()
        : `Upkeep report: ${definition.title}`;

    // A page that can't be made still leaves the summary in the Inbox
    const page = yield* writePage(definition, outcome).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`Couldn't write the report page: ${reason(cause)}`).pipe(
          Effect.as(null),
        ),
      ),
    );

    const sent = yield* InboxTell.send({
      project_path: project,
      thread,
      subject: `${definition.title} ${outcome.date}`,
      body: outcome.markdown,
      idempotency_key: `upkeep-report-${definition.id}-${outcome.at}`,
      ...(page !== null && { attachments: [page] }),
    }).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(
          `Couldn't post report to Inbox thread "${thread}": ${reason(cause)}`,
        ).pipe(Effect.as(null)),
      ),
    );

    if (sent !== null) {
      inboxThread = sent.thread_id;
      inboxMessage = sent.message_id;
    }
  }

  yield* reporter.putReportEntry(definition.id, {
    runId: reporter.runId ?? "local",
    at: outcome.at,
    headline: outcome.headline,
    summary: outcome.summary,
    summaryModel: outcome.summaryModel,
    markdown: outcome.markdown,
    data: outcome.data,
    snapshot: outcome.snapshot,
    inboxThread,
    inboxMessage,
  });

  yield* summary(`${definition.title}: ${outcome.headline}`);
});
