/**
 * The automation catalogue in `spec/automations.md` against the parser: every
 * definition the switch lands (the built-ins, the machine stage templates with
 * their placeholders filled, and the suggested ones) parses with
 * `parseDefinition`, so the landing can't carry a file Automations refuses.
 */
import { expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { parseDefinition } from "@upkeep/api/automations/definition";
import { WikiPath } from "@upkeep/api/ids";
import { Effect, FileSystem, Result } from "effect";

/** The placeholders X1 fills per machine, with public stand-ins. */
const filled = (text: string) =>
  text
    .replaceAll("<machine>", "machine-a")
    .replaceAll("<packages-repo>", "owner/packages")
    .replaceAll("<publish-workflow>", "Publish packages");

const catalogue = await Effect.runPromise(
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(
      new URL("../../../../spec/automations.md", import.meta.url).pathname,
    ),
  ).pipe(Effect.provide(BunFileSystem.layer)),
);

const definitions = [...catalogue.matchAll(/```markdown\n([\s\S]*?)\n```/g)]
  .map((match) => filled(match[1] ?? ""))
  .map((text) => ({ id: /^id: (.+)$/m.exec(text)?.[1] ?? "", text }));

test("the catalogue holds every built-in, machine stage and suggested definition", () => {
  expect(definitions).toHaveLength(40);
  expect(new Set(definitions.map(({ id }) => id)).size).toBe(40);
});

test("every definition in the catalogue parses", () => {
  const issues = definitions.flatMap(({ id, text }) => {
    const result = parseDefinition({
      path: WikiPath.make(`automations/${id}.md`),
      text: `${text}\n`,
    });

    return Result.isFailure(result) ? [{ id, issues: result.failure }] : [];
  });

  expect(issues).toEqual([]);
});
