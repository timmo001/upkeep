/**
 * Definition parsing, a pure module: an automation's wiki file in, a
 * `Definition` or its issues out. Named here for the Automations part (S6)
 * to implement; the server's index and the dashboard's editor both use it.
 *
 * The file is front matter (YAML) and free Markdown. Triggers and steps are
 * written as single-key maps and become the `Trigger` and `StepCall` unions;
 * an agent's `section:<name>` prompt becomes the body's `## Prompt: <name>`
 * section. Every problem is collected as an `Issue`, nothing throws.
 */
import { Cron, Predicate, Result, Schema, SchemaIssue } from "effect";
import * as YAML from "yaml";
import { type WikiPath, Json } from "../ids.ts";
import { agentOnlySteps, bindable, StepCall } from "../steps.ts";
import { Definition, type Issue } from "./Schema.ts";

export interface ParseInput {
  readonly path: WikiPath;
  /** The file's Markdown, front matter included. */
  readonly text: string;
}

export type ParseDefinition = (
  input: ParseInput,
) => Result.Result<Definition, ReadonlyArray<Issue>>;

/** A YAML map: the front matter itself, and each trigger's and step's settings. */
const Mapping = Schema.Record(Schema.String, Json);

const isMapping = Schema.is(Mapping);
const decodeJson = Schema.decodeUnknownResult(Json);

const triggerTags = new Map([
  ["schedule", "Schedule"],
  ["github", "GitHub"],
  ["upkeep", "Upkeep"],
  ["by-hand", "ByHand"],
]);

const stepIds = new Set(Object.keys(StepCall.cases));

const bindableFields = new Map(Object.entries(bindable));

const agentOnly = new Set<string>(agentOnlySteps);

const decodeDefinition = Schema.decodeUnknownResult(Definition);
const formatSchemaIssue = SchemaIssue.makeFormatterStandardSchemaV1();

const sectionPrefix = "section:";

const issue = (path: string, message: string): Issue => ({ path, message });

/** The front matter's text and the Markdown after it, or nothing when the file has no front matter. */
const split = (text: string) => {
  const lines = text.split(/\r?\n/);

  if (lines[0]?.trimEnd() !== "---") return undefined;

  const end = lines.findIndex(
    (line, index) => index > 0 && line.trimEnd() === "---",
  );

  if (end === -1) return undefined;

  return {
    front: lines.slice(1, end).join("\n"),
    body: lines.slice(end + 1).join("\n"),
  };
};

/** Each `## Prompt: <name>` section of the body, up to the next `##` heading, trimmed. */
const promptSections = (body: string) => {
  const found = new Map<string, string>();
  let name: string | undefined;
  let collected: Array<string> = [];

  const close = () => {
    if (name !== undefined && !found.has(name))
      found.set(name, collected.join("\n").trim());

    name = undefined;
    collected = [];
  };

  for (const line of body.split(/\r?\n/)) {
    const heading = /^## Prompt:\s*(.+?)\s*$/.exec(line)?.[1];

    if (heading !== undefined) {
      close();
      name = heading;
    } else if (/^##\s/.test(line)) {
      close();
    } else if (name !== undefined) {
      collected.push(line);
    }
  }

  close();

  return found;
};

/** A single-key map's key and its settings, or why it isn't one. */
const singleKey = (item: Json) => {
  if (!isMapping(item)) return Result.fail("Expected a map with one key");

  const keys = Object.keys(item);
  const key = keys[0];

  if (keys.length !== 1 || key === undefined)
    return Result.fail("Expected a map with exactly one key");

  const input = item[key];

  if (input === null || input === undefined)
    return Result.succeed({ key, input: {} });

  if (!isMapping(input))
    return Result.fail(`Expected "${key}" to be a map of settings`);

  return Result.succeed({ key, input });
};

const resolvePrompt = (
  value: Json | undefined,
  path: string,
  sections: ReadonlyMap<string, string>,
  issues: Array<Issue>,
) => {
  if (!Predicate.isString(value) || !value.startsWith(sectionPrefix))
    return value;

  const name = value.slice(sectionPrefix.length).trim();
  const section = sections.get(name);

  if (section === undefined) {
    issues.push(issue(path, `There is no "## Prompt: ${name}" section`));

    return value;
  }

  if (section === "") {
    issues.push(issue(path, `The "## Prompt: ${name}" section is empty`));

    return value;
  }

  return section;
};

const withPrompts = (
  input: typeof Mapping.Type,
  at: string,
  sections: ReadonlyMap<string, string>,
  issues: Array<Issue>,
) => {
  const prompt = resolvePrompt(input.prompt, `${at}.prompt`, sections, issues);
  const resolved = Object.fromEntries(Object.entries(input));

  if (prompt !== undefined) resolved.prompt = prompt;

  const prompts = input.prompts;

  if (prompts === undefined || !isMapping(prompts)) return resolved;

  return {
    ...resolved,
    prompts: Object.fromEntries(
      Object.entries(prompts).map(([kind, text]) => [
        kind,
        resolvePrompt(text, `${at}.prompts.${kind}`, sections, issues) ?? null,
      ]),
    ),
  };
};

interface Item {
  readonly index: number;
  readonly tag: string;
  readonly input: typeof Mapping.Type;
}

export const parseDefinition: ParseDefinition = ({ path, text }) => {
  const parts = split(text);

  if (parts === undefined)
    return Result.fail([issue("", "The file has no front matter")]);

  const yaml = Result.try({
    try: () => YAML.parse(parts.front, { logLevel: "error" }),
    catch: (error) =>
      issue(
        "",
        `The front matter isn't valid YAML: ${error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error)}`,
      ),
  });

  if (Result.isFailure(yaml)) return Result.fail([yaml.failure]);

  const decodedFront = decodeJson(yaml.success);

  if (Result.isFailure(decodedFront) || !isMapping(decodedFront.success))
    return Result.fail([issue("", "The front matter must be a map")]);

  const front = decodedFront.success;
  const own = Object.fromEntries(Object.entries(front));
  const issues: Array<Issue> = [];
  const triggers: Array<Item> = [];
  const steps: Array<Item> = [];
  let triggersBroken = false;

  const written = front.triggers;

  if (Array.isArray(written)) {
    own.triggers = written.map((item, index) => {
      const entry = singleKey(item);

      if (Result.isFailure(entry)) {
        triggersBroken = true;
        issues.push(issue(`triggers.${index}`, entry.failure));

        return null;
      }

      const tag = triggerTags.get(entry.success.key);

      if (tag === undefined) {
        triggersBroken = true;
        issues.push(
          issue(
            `triggers.${index}`,
            `Unknown trigger "${entry.success.key}": use schedule, github, upkeep or by-hand`,
          ),
        );

        return null;
      }

      triggers.push({ index, tag, input: entry.success.input });

      return { ...entry.success.input, _tag: tag };
    });
  }

  const sections = promptSections(parts.body);
  const listed = front.steps;

  if (Array.isArray(listed)) {
    own.steps = listed.map((item, index) => {
      const entry = singleKey(item);

      if (Result.isFailure(entry)) {
        issues.push(issue(`steps.${index}`, entry.failure));

        return null;
      }

      const { key } = entry.success;

      if (!stepIds.has(key)) {
        issues.push(issue(`steps.${index}`, `Unknown step "${key}"`));

        return null;
      }

      const input =
        key === "agent"
          ? withPrompts(entry.success.input, `steps.${index}`, sections, issues)
          : entry.success.input;

      steps.push({ index, tag: key, input });

      return { ...input, _tag: key };
    });
  }

  const reported = issues.map((each) => each.path);

  const decoded = decodeDefinition(own, { onExcessProperty: "error" });

  if (Result.isFailure(decoded)) {
    for (const each of formatSchemaIssue(decoded.failure.issue).issues) {
      const at = (each.path ?? [])
        .map((part) => String(Predicate.isObject(part) ? part.key : part))
        .join(".");

      const covered = reported.some(
        (known) => at === known || at.startsWith(`${known}.`),
      );

      if (!covered) issues.push(issue(at, each.message));
    }
  }

  const fileId = path.split("/").pop()?.replace(/\.md$/, "");
  const id = front.id;

  if (Predicate.isString(id) && id !== fileId)
    issues.push(
      issue("id", `The id must match the file's name, ${fileId ?? ""}`),
    );

  if (front.machine !== undefined && front.prefer !== undefined)
    issues.push(
      issue(
        "prefer",
        "Set machine or prefer, not both: machine runs it only there, prefer lists where it goes first",
      ),
    );

  const first = steps.find((step) => step.index === 0);

  if (first !== undefined && agentOnly.has(first.tag))
    issues.push(issue("steps.0", "The first step must be a script check"));

  for (const trigger of triggers) {
    const cron = trigger.input.cron;

    if (trigger.tag !== "Schedule" || !Predicate.isString(cron)) continue;

    if (
      cron.trim().split(/\s+/).length !== 5 ||
      Result.isFailure(Cron.parse(cron))
    )
      issues.push(
        issue(
          `triggers.${trigger.index}.cron`,
          `"${cron}" isn't a five-field cron expression`,
        ),
      );
  }

  const onlySchedules =
    !triggersBroken &&
    Array.isArray(written) &&
    triggers.every((trigger) => trigger.tag === "Schedule");

  if (onlySchedules) {
    for (const step of steps) {
      for (const field of bindableFields.get(step.tag) ?? []) {
        if (step.input[field] === undefined)
          issues.push(
            issue(
              `steps.${step.index}.${field}`,
              `Nothing fires this with a ${field}`,
            ),
          );
      }
    }

    if (front.coordinator === "by-repo")
      issues.push(
        issue(
          "coordinator",
          "Nothing fires this with a repository to route by",
        ),
      );
  }

  if (issues.length > 0 || Result.isFailure(decoded))
    return Result.fail(issues);

  return Result.succeed(decoded.success);
};
