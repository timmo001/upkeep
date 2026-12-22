/**
 * The `wiki-check` step: verifies wiki entries against the real world and
 * finds work that has gone quiet. `check` picks the entries never verified or
 * verified longer ago than `staleDays` (oldest first, at most `perRun`) and
 * the work in progress with no log entry for 14 days; `act` starts one
 * researcher agent for them. A page that holds is stamped, a wrong one gets a
 * fix proposed (the Wiki lands it), one that contradicts a decision of the
 * user's becomes a decision proposal with none of their words (the Wiki holds
 * it for them), and each stale piece of work is noted in the Log. Under `hold`
 * nothing is stamped, proposed or logged and one held item lists the verdicts.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { WikiPath, type WorkId } from "@upkeep/api/ids";
import {
  defineStep,
  Output,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import { AgentRun } from "../../agents/run/AgentRun.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { sectionKey, WikiCheckConfig } from "./config.ts";
import { isStale, selectEntries } from "./select.ts";
import { decodeStale, pageVerdicts, workVerdicts } from "./verdict.ts";

const failed = (message: string) =>
  new StepFailed({ step: "wiki-check", message, transient: false });

const PageData = Schema.Struct({ path: WikiPath });

const decodePath = Schema.decodeUnknownOption(PageData);

const settings = Effect.gen(function* () {
  const worker = yield* WorkerConfig;

  return yield* worker
    .section(sectionKey, WikiCheckConfig)
    .pipe(Effect.mapError((error) => failed(error.message)));
});

export const check = Effect.fn("wiki-check.check")(function* (
  input: StepInput<"wiki-check">,
  _context: StepContext,
) {
  const wiki = yield* Wiki;
  const work = yield* Work;
  const log = yield* Log;
  const runLog = yield* RunLog;
  const config = yield* settings;
  const now = yield* Clock.currentTimeMillis;

  const entries = selectEntries(yield* wiki.index(), {
    now,
    staleDays: config.staleDays,
    perRun: config.perRun,
    coordinator: input.coordinator,
  });

  const pages = entries.map((entry): Finding => ({
    key: `wiki-check:${entry.path}`,
    kind: "entry",
    summary: `${entry.title} (${entry.path}) was ${
      entry.verifiedAt === undefined
        ? "never verified"
        : `last verified ${DateTime.formatIso(entry.verifiedAt)}`
    }`,
    data: {
      path: entry.path,
      title: entry.title,
      kind: entry.kind,
      verifiedAt:
        entry.verifiedAt === undefined
          ? null
          : DateTime.formatIso(entry.verifiedAt),
    },
  }));

  const moving = yield* work.list({
    states: ["in-progress"],
    ...(input.coordinator !== undefined && { coordinator: input.coordinator }),
  });

  const stale: Array<Finding> = [];

  for (const item of moving) {
    const latest = (yield* log.read({ work: item.id, limit: 1 })).entries[0];

    if (
      isStale({
        now,
        days: config.staleWorkDays,
        lastEntryAt:
          latest === undefined ? undefined : DateTime.toEpochMillis(latest.at),
        createdAt: DateTime.toEpochMillis(item.createdAt),
      })
    )
      stale.push({
        key: `wiki-check:work:${item.id}`,
        kind: "stale-work",
        summary: `${item.title} has had nothing for ${config.staleWorkDays} days`,
        data: {
          kind: "stale-work",
          work: item.id,
          title: item.title,
          coordinator: item.coordinator,
        },
      });
  }

  if (pages.length + stale.length === 0)
    yield* runLog.info(
      "No wiki entry is due a check and no work has gone quiet",
    );

  return [...pages, ...stale];
});

const askFor = (
  pages: ReadonlyArray<{ readonly path: string; readonly markdown: string }>,
  stale: ReadonlyArray<{ readonly work: WorkId; readonly title: string }>,
  days: number,
) =>
  [
    "Check these wiki pages against what's real (the repositories, machines and services they describe, and anything else you can read here). Edit nothing.",
    `Return one finding per page, with data { "path": "<the page's path>", "verdict": "holds" | "wrong" | "contradicts" }. A "wrong" page also carries data.text, data.heading and data.why. data.heading names the \`###\` entry to rewrite, and data.text is that entry as it should read now, without the heading line, keeping its \`Kind:\` line as it is. Leave data.heading out only when data.text is the whole page below its title: with no heading, the text replaces all of that. "contradicts" means a decision of the user's no longer matches what's real; give it the same text, heading and why, with the entry's \`Kind:\` line unchanged. It always needs data.heading.`,
    stale.length === 0
      ? ""
      : `These pieces of work have had no log entry for ${days} days. Return one more finding for each, with data { "work": "<its id>", "live": true | false }, saying whether it's still live.\n${stale.map((item) => `- ${item.work}: ${item.title}`).join("\n")}`,
    ...pages.map((page) => `## ${page.path}\n\n${page.markdown}`),
  ]
    .filter((part) => part !== "")
    .join("\n\n");

export const act = Effect.fn("wiki-check.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"wiki-check">,
  context: StepContext,
) {
  const wiki = yield* Wiki;
  const log = yield* Log;
  const runLog = yield* RunLog;
  const agentRun = yield* AgentRun;
  const current = yield* CurrentRun;
  const config = yield* settings;

  const paths = findings.flatMap((finding) => {
    const data = decodePath(finding.data);

    return finding.kind === "entry" && Option.isSome(data)
      ? [data.value.path]
      : [];
  });

  const stale = findings.flatMap((finding) => {
    const data = decodeStale(finding.data);

    return Option.isSome(data) ? [data.value] : [];
  });

  const pages = yield* Effect.forEach(paths, (path) =>
    wiki.page({ path }).pipe(
      Effect.map((page) => [{ path, markdown: page.markdown }]),
      Effect.catchTag("PageNotFound", () =>
        runLog.warn(`${path} is no longer in the wiki`).pipe(Effect.as([])),
      ),
    ),
  );

  const present = pages.flat();

  if (present.length + stale.length === 0)
    return {
      outcome: "nothing",
      summary: "Nothing left to check",
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  const result = yield* Effect.scoped(
    agentRun.run({
      key: `${context.run}:${current.index}:wiki-check`,
      role: "researcher",
      prompt: askFor(present, stale, config.staleWorkDays),
      output: "findings",
      title: "Wiki check",
      why: `Verifying ${present.length} wiki entries, step ${current.index + 1}`,
      findings: [],
      workspace: "scratch",
      edits: false,
    }),
  );

  if (result.outcome.outcome === "held")
    return {
      outcome: "held",
      summary: result.outcome.summary,
      findings: result.outcome.findings,
      outputs: result.outcome.outputs,
      agent: true,
    } satisfies StepOutcome;

  const verdicts = pageVerdicts(
    result.outcome.findings,
    new Set(present.map((page) => page.path)),
  );

  const live = workVerdicts(
    result.outcome.findings,
    new Set(stale.map((item) => item.work)),
  );

  const by = input.coordinator ?? context.coordinator;
  const summary = `${verdicts.filter((v) => v.verdict === "holds").length} hold, ${verdicts.filter((v) => v.verdict === "wrong").length} wrong, ${verdicts.filter((v) => v.verdict === "contradicts").length} contradict a decision, ${stale.length} quiet pieces of work`;

  if (context.hold) {
    const held = yield* Held;
    const title = `Wiki check: ${verdicts.length} verdicts`;

    const body = [
      ...verdicts.map((verdict) => `${verdict.path}: ${verdict.verdict}`),
      ...stale.map(
        (item) =>
          `${item.title} has had nothing for ${config.staleWorkDays} days`,
      ),
    ].join("\n");

    const item = yield* held.hold({
      key: `${context.run}:wiki-check`,
      kind: "output",
      coordinator: context.coordinator,
      title,
      summary: body,
      choices: [],
      about: { run: context.run, subject: `wiki-check:${context.coordinator}` },
    });

    return {
      outcome: "held",
      summary,
      findings: result.outcome.findings,
      outputs: [
        Output.cases.Held.make({ held: item.id, title, summary: body }),
      ],
      agent: true,
    } satisfies StepOutcome;
  }

  for (const verdict of verdicts) {
    if (verdict.verdict === "holds") {
      yield* wiki
        .stamp({ path: verdict.path, by })
        .pipe(
          Effect.catchTag("PageNotFound", () =>
            runLog.warn(`${verdict.path} went before it could be stamped`),
          ),
        );

      continue;
    }

    const proposed = yield* wiki
      .propose({
        key: `${context.run}:wiki-check:${verdict.path}`,
        path: verdict.path,
        kind: verdict.verdict === "wrong" ? "fix" : "decision",
        text: verdict.text,
        ...(verdict.heading !== undefined && { heading: verdict.heading }),
        why: verdict.why ?? `The wiki check found it ${verdict.verdict}`,
        ...(verdict.verdict === "contradicts" && { urgent: false }),
        by: { coordinator: by, session: result.session },
      })
      .pipe(
        Effect.as(true),
        Effect.catchTags({
          ProposalInvalid: (error) =>
            runLog
              .warn(
                `The wiki refused the ${verdict.path} proposal: ${error.message}`,
              )
              .pipe(Effect.as(false)),
          PageNotFound: () =>
            runLog
              .warn(`${verdict.path} went before it could be proposed to`)
              .pipe(Effect.as(false)),
        }),
      );

    if (proposed)
      yield* runLog.info(`${verdict.path} is ${verdict.verdict}, proposed`);
  }

  for (const item of stale)
    yield* log.append({
      key: `${context.run}:wiki-check:work:${item.work}`,
      kind: "work",
      text:
        live.get(item.work) === false
          ? `${item.title} has had nothing for ${config.staleWorkDays} days, and looks finished`
          : `${item.title} has had nothing for ${config.staleWorkDays} days`,
      notable: true,
      level: "info",
      coordinator: item.coordinator,
      work: item.work,
    });

  return {
    outcome: "done",
    summary,
    findings: result.outcome.findings,
    outputs: [],
    agent: true,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "wiki-check",
  Wiki | Work | Log | Held | RunLog | AgentRun | WorkerConfig | CurrentRun
>({ id: "wiki-check", check, act });
