/**
 * A CODEOWNERS file read as GitHub reads it, as Shepherd trusts whoever it
 * names on a repository that won't say who can write to it.
 */
import { expect, test } from "bun:test";
import { ownersFor, parseCodeowners } from "./Codeowners.ts";

const usersOf = (text: string, file: string) => [
  ...ownersFor(parseCodeowners(text), [file]).users,
];

test("a pattern owns the paths GitHub says it does, and no others", () => {
  const cases: ReadonlyArray<
    readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]
  > = [
    ["*", ["a.ts", "a/b/c.ts"], []],
    ["*.js", ["a.js", "a/b.js"], ["a.jsx", "a.ts"]],
    ["/build/logs/", ["build/logs/a/b"], ["x/build/logs/a", "build/logs"]],
    ["apps/", ["apps/a", "x/apps/a/b"], ["apps", "myapps/a"]],
    ["docs/*", ["docs/a.md"], ["docs/a/b.md", "x/docs/a.md"]],
    ["/homeassistant/zha", ["homeassistant/zha/a.py"], ["homeassistant/zha2"]],
    ["**/logs", ["logs", "a/b/logs/c"], ["a/logs2"]],
    ["a/**/b", ["a/b", "a/x/y/b"], ["a/xb"]],
    ["a/**", ["a/x/y"], ["a", "b/a/x"]],
    ["tests/z?a*", ["tests/zha/a.py", "tests/zwave"], ["tests/x/zha"]],
    ["a.b", ["a.b"], ["axb"]],
  ];

  for (const [pattern, owned, unowned] of cases) {
    for (const file of owned)
      expect([pattern, file, usersOf(`${pattern} @one`, file)]).toEqual([
        pattern,
        file,
        ["one"],
      ]);

    for (const file of unowned)
      expect([pattern, file, usersOf(`${pattern} @one`, file)]).toEqual([
        pattern,
        file,
        [],
      ]);
  }
});

test("the last rule wins, one without owners unowns, and users and teams are told apart", () => {
  const rules = parseCodeowners(
    [
      "# A comment",
      "",
      "[Section] @section",
      "^[Optional]",
      "*  @Everyone  # and why",
      "/src/ @One @Org/Core someone@example.com",
      "/src/vendor/",
      "/src/mail.ts someone@example.com",
    ].join("\n"),
  );

  expect(ownersFor(rules, ["src/a.ts"])).toEqual({
    users: new Set(["one"]),
    teams: new Set(["org/core"]),
  });
  expect(ownersFor(rules, ["src/vendor/a.ts", "src/mail.ts"])).toEqual({
    users: new Set(),
    teams: new Set(),
  });
  expect(ownersFor(rules, ["src/a.ts", "README.md"]).users).toEqual(
    new Set(["one", "everyone"]),
  );
});
