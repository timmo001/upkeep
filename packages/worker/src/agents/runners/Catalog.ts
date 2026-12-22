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
import { Effect } from "effect";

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
export const list = (
  oc: OpenCode["Service"],
  directory: string,
  session?: Wire.SessionInfo,
): Effect.Effect<Listed, CallError> =>
  Effect.map(settled(oc, directory), (found) => {
    const rules = rulesOf(found.agents, session);

    return {
      commands: found.commands.map((command) => ({
        name: command.name,
        ...described(command.description),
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
