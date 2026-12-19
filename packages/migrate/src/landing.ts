/**
 * The landing: the wiki changes the switch makes, built as one set of files
 * and nothing else. The built-in automations, the machine stages (one set
 * per machine, filled in from the private overlay) and the suggested ones
 * come from `spec/automations.md`, bundled into the binary as text; each
 * report the old Upkeep kept becomes a switched-off definition; Grok Build
 * imports land off too; and the decision sort, the trims, his interests
 * page and each coordinator's page come from the wiki-sort manifest and the
 * coordinators' own records. Every definition is parsed with the same
 * parser Automations loads them with, so the landing can't carry a file it
 * would refuse. Pure: the import writes the files and a later step commits
 * them as one commit.
 */
// oxlint-disable-next-line typescript/triple-slash-reference -- the cli compiles this file too, and needs its `*.md` declaration
/// <reference path="./types/text.d.ts" />
import { parseDefinition } from "@upkeep/api/automations/definition";
import { WikiPath } from "@upkeep/api/ids";
import { seeds } from "@upkeep/server/coordinators/seed";
import { Option, Result, Schema } from "effect";
import * as YAML from "yaml";
import catalogue from "../../../spec/automations.md" with { type: "text" };
import type { StageMachine } from "./overlay.ts";

export const WikiSort = Schema.Struct({
  /** Pages the decision sort writes, by wiki path without `.md`. */
  pages: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Pages the trims remove, by wiki path without `.md`. */
  trims: Schema.optionalKey(Schema.Array(Schema.String)),
  /** His interests page. */
  interests: Schema.optionalKey(Schema.String),
  /** A coordinator's page, by its id, in place of the one made from its record. */
  coordinators: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export interface WikiSort extends Schema.Schema.Type<typeof WikiSort> {}

export const decodeWikiSort = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WikiSort),
);

/** A report row of the old store, as the import read it. */
export interface ReportRow {
  readonly id: string;
  readonly body: string;
}

/** An automation file from outside, such as a Grok Build import. It must name a `source`, so it lands off. */
export interface Extra {
  readonly path: string;
  readonly text: string;
}

export interface LandingInput {
  readonly reports: ReadonlyArray<ReportRow>;
  readonly machines: ReadonlyArray<StageMachine>;
  readonly extras: ReadonlyArray<Extra>;
  readonly sort?: WikiSort | undefined;
}

export interface File {
  /** Relative to the wiki's root. */
  readonly path: string;
  readonly text: string;
}

export interface Problem {
  readonly path: string;
  readonly message: string;
}

export interface Landing {
  readonly files: ReadonlyArray<File>;
  /** Pages to remove. */
  readonly trims: ReadonlyArray<string>;
  /** The legacy ids of the reports that landed as definitions. */
  readonly reports: ReadonlySet<string>;
  readonly problems: ReadonlyArray<Problem>;
}

const ReportBody = Schema.Struct({
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.NullishOr(Schema.String)),
  schedule: Schema.optionalKey(Schema.NullishOr(Schema.String)),
  prompt: Schema.optionalKey(Schema.NullishOr(Schema.String)),
  kind: Schema.optionalKey(Schema.String),
  sections: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

const decodeReport = Schema.decodeUnknownOption(
  Schema.fromJsonString(ReportBody),
);

const slugOf = (id: string) =>
  id
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");

/** The built-in, machine stage and suggested definitions as the catalogue gives them. */
const catalogued = [...catalogue.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map(
  (match) => match[1] ?? "",
);

const idOf = (text: string) => /^id: (.+)$/m.exec(text)?.[1]?.trim() ?? "";

const placeholders = ["<machine>", "<packages-repo>", "<publish-workflow>"];

const hasPlaceholder = (text: string) =>
  placeholders.some((each) => text.includes(each));

const fill = (text: string, machine: StageMachine) =>
  text
    .replaceAll("<machine>", machine.id)
    .replaceAll("<packages-repo>", machine.packagesRepo ?? "<packages-repo>")
    .replaceAll(
      "<publish-workflow>",
      machine.publishWorkflow ?? "<publish-workflow>",
    );

/** A report of the old Upkeep as a switched-off definition: a script check, then an agent that writes it. */
const reportDefinition = (id: string, body: typeof ReportBody.Type) => {
  // The old store kept an empty schedule for a report run only by hand
  const schedule = body.schedule?.trim() ?? "";

  const prompt =
    body.prompt?.trim() ||
    `Write the ${body.title} report. It was a ${body.kind ?? "configured"} report in the old Upkeep with ${body.sections?.length ?? 0} scanner sections, kept in the switch's export.`;

  const front = YAML.stringify({
    id,
    title: body.title,
    description:
      body.description ?? `${body.title}, imported from the old Upkeep`,
    coordinator: "general",
    enabled: false,
    source: "report-import",
    when: "any-time",
    coalesce: "none",
    triggers: [
      ...(schedule === "" ? [] : [{ schedule: { cron: schedule } }]),
      { "by-hand": {} },
    ],
    steps: [
      { noop: {} },
      {
        agent: {
          role: "researcher",
          prompt: "section:report",
          output: "report",
          timeBox: 30,
        },
      },
    ],
  });

  return `---\n${front}---\n\nImported from the old Upkeep's report ${body.title}. It lands switched off.\n\n## Prompt: report\n\n${prompt}\n`;
};

const isSafePath = (path: string) =>
  path !== "" &&
  !path.startsWith("/") &&
  !path.split("/").some((part) => part === ".." || part === "");

const coordinatorPage = (id: string) => {
  const found = seeds.find((each) => each.id === id);

  if (found === undefined) return undefined;

  const repos = found.remit.repos.map((repo) => `- ${repo}`);

  return [
    `# ${found.name}`,
    "",
    found.description,
    "",
    "## Remit",
    "",
    ...(repos.length === 0 ? ["No repositories are named yet."] : repos),
    "",
    "## Standing notes",
    "",
    "The old Upkeep's notes wait as proposals for review; none are written here.",
    "",
  ].join("\n");
};

/** The set of files the switch lands, and what's wrong with any of them. */
export const build = (input: LandingInput): Landing => {
  const files: Array<File> = [];
  const problems: Array<Problem> = [];
  const reports = new Set<string>();

  /** What Automations would refuse in the file, or nothing. */
  const refused = (
    path: string,
    text: string,
    imported: boolean,
  ): ReadonlyArray<Problem> => {
    const parsed = parseDefinition({ path: WikiPath.make(path), text });

    if (Result.isFailure(parsed))
      return parsed.failure.map((each) => ({
        path,
        message: `${each.path}: ${each.message}`,
      }));

    if (imported && parsed.success.source === undefined)
      return [
        {
          path,
          message:
            "an imported definition must name its source, so it lands off",
        },
      ];

    if (imported && parsed.success.enabled)
      return [{ path, message: "an imported definition must land off" }];

    return [];
  };

  const add = (path: string, body: string, imported: boolean) => {
    const text = body.endsWith("\n") ? body : `${body}\n`;
    const found = refused(path, text, imported);

    if (found.length > 0) problems.push(...found);
    else files.push({ path, text });
  };

  for (const text of catalogued) {
    if (!hasPlaceholder(text)) {
      add(`automations/${idOf(text)}.md`, text, false);
      continue;
    }

    for (const machine of input.machines) {
      const filled = fill(text, machine);
      const stage = idOf(filled).slice(`machine-${machine.id}-`.length);

      // The first-party stage needs the machine's packages repository and
      // workflow, and a machine that names its stages gets only those
      if (
        !hasPlaceholder(filled) &&
        (machine.stages === undefined || machine.stages.includes(stage))
      )
        add(`automations/${idOf(filled)}.md`, filled, false);
    }
  }

  // A report Automations would refuse isn't a problem with the landing: its
  // row is left out of `reports`, so the import exports it instead
  for (const row of input.reports) {
    const body = decodeReport(row.body);
    const slug = slugOf(row.id);

    if (Option.isNone(body) || slug === "") continue;

    const id = `report-${slug}`;
    const path = `automations/${id}.md`;
    const text = reportDefinition(id, body.value);

    if (refused(path, text, true).length === 0) {
      files.push({ path, text });
      reports.add(row.id);
    }
  }

  for (const extra of input.extras)
    if (isSafePath(extra.path)) add(extra.path, extra.text, true);
    else problems.push({ path: extra.path, message: "not a path in the wiki" });

  const sort = input.sort;

  for (const [path, text] of Object.entries(sort?.pages ?? {}))
    if (isSafePath(path)) files.push({ path: `${path}.md`, text });
    else problems.push({ path, message: "not a path in the wiki" });

  if (sort?.interests !== undefined)
    files.push({ path: "interests.md", text: sort.interests });

  for (const seed of seeds) {
    const page = sort?.coordinators?.[seed.id] ?? coordinatorPage(seed.id);

    if (page !== undefined)
      files.push({ path: `coordinators/${seed.id}.md`, text: page });
  }

  const trims = (sort?.trims ?? []).flatMap((path) => {
    if (isSafePath(path)) return [`${path}.md`];

    problems.push({ path, message: "not a path in the wiki" });

    return [];
  });

  return { files, trims, reports, problems };
};
