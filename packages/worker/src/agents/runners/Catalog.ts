/**
 * What a folder's OpenCode lists for a chat's box: its commands, skills,
 * agents and references, with the skills the session's agent may not use left
 * out. OpenCode boots a folder on the first call that names it and answers
 * that one with empty lists, filling them over the next second or two, so an
 * empty or still growing answer is read again for a few seconds.
 */
import { mayUse } from "@upkeep/api/sessions/catalog";
import type { Listed } from "@upkeep/api/sessions/Schema";
import type { CallError, OpenCode } from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Effect, FileSystem, Path } from "effect";

/** How long apart a booting folder is read again, and how many times at most. */
const wait = "500 millis";
const reads = 8;

const read = (oc: OpenCode["Service"], directory: string) =>
  Effect.all(
    {
      commands: oc.commands(directory),
      skills: oc.skills(directory),
      agents: oc.agents(directory),
      references: oc.references(directory),
    },
    { concurrency: 4 },
  );

type Lists = Effect.Success<ReturnType<typeof read>>;

const sameSize = (a: Lists, b: Lists) =>
  a.commands.length === b.commands.length &&
  a.skills.length === b.skills.length &&
  a.agents.length === b.agents.length &&
  a.references.length === b.references.length;

/** A booted folder always has commands, OpenCode's built-ins among them. */
const settled = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  directory: string,
) {
  let found = yield* read(oc, directory);

  if (found.commands.length > 0 && found.skills.length > 0) return found;

  for (let again = 0; again < reads; again++) {
    yield* Effect.sleep(wait);

    const next = yield* read(oc, directory);
    const done = next.commands.length > 0 && sameSize(found, next);

    found = next;

    if (done) break;
  }

  return found;
});

const described = (description: string | null | undefined) =>
  description === null || description === undefined || description === ""
    ? {}
    : { description };

/** The permission rules a session works under: its agent's, then its own. */
const rulesOf = (
  agents: Wire.Agents["data"],
  session: Wire.SessionInfo | undefined,
) => {
  const agent =
    agents.find((each) => each.id === session?.agent) ??
    agents.find((each) => each.mode !== "subagent" && each.hidden !== true);

  return [...(agent?.permissions ?? []), ...(session?.permissions ?? [])];
};

/** The catalogue of `directory`, as the agent of `session` may use it. */
/** OpenCode's placeholder for one argument by its position. */
const byPosition = /\$[1-9]/;

const frontmatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

/** A folder's command files, name and template, through any links. */
const commandFiles = (
  folder: string,
  under = "",
): Effect.Effect<
  ReadonlyArray<readonly [string, string]>,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const names = yield* fs
      .readDirectory(path.join(folder, under))
      .pipe(Effect.orElseSucceed((): Array<string> => []));

    const found = yield* Effect.forEach(names.toSorted(), (name) => {
      const file = path.join(under, name);

      // Not a file's name, so a folder or nothing of OpenCode's
      if (!name.endsWith(".md")) return commandFiles(folder, file);

      return fs.readFileString(path.join(folder, file)).pipe(
        Effect.map((text) => [
          [
            file.slice(0, -".md".length),
            text.replace(frontmatter, ""),
          ] as const,
        ]),
        Effect.orElseSucceed(() => []),
      );
    });

    return found.flat();
  });

/**
 * The commands that split their arguments across `$1`, `$2`. OpenCode's list
 * has no templates, so they are read from where it says its config is.
 */
const positional = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  directory: string,
) {
  const path = yield* Path.Path;
  const found = new Set<string>();

  // One OpenCode can't say costs the warning, not the list
  const config = yield* oc
    .config(directory)
    .pipe(Effect.orElseSucceed((): Wire.Config => []));

  for (const entry of config) {
    const templates =
      entry.type === "directory" && entry.path !== undefined
        ? [
            ...(yield* commandFiles(path.join(entry.path, "command"))),
            ...(yield* commandFiles(path.join(entry.path, "commands"))),
          ]
        : Object.entries(entry.info?.commands ?? {}).map(
            ([name, command]) => [name, command.template] as const,
          );

    for (const [name, template] of templates)
      if (byPosition.test(template)) found.add(name);
      else found.delete(name);
  }

  return found;
});

export const list = (
  oc: OpenCode["Service"],
  directory: string,
  session?: Wire.SessionInfo,
): Effect.Effect<Listed, CallError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const found = yield* settled(oc, directory);
    const split = yield* positional(oc, directory);
    const rules = rulesOf(found.agents, session);

    return {
      commands: found.commands.map((command) => ({
        name: command.name,
        ...described(command.description),
        ...(split.has(command.name) && { positional: true }),
      })),
      skills: found.skills
        .filter((skill) => mayUse(rules, skill.id))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          ...described(skill.description),
        })),
      agents: found.agents
        .filter((agent) => agent.hidden !== true)
        .map((agent) => ({
          id: agent.id,
          name: agent.name ?? agent.id,
          mode: agent.mode,
          ...described(agent.description),
        })),
      references: found.references
        .filter((reference) => reference.hidden !== true)
        .map((reference) => ({
          name: reference.name,
          path: reference.path,
          ...described(reference.description),
        })),
    };
  });
