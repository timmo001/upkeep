/**
 * The skill Shepherd's fixing agent works by, from `skills/` in this
 * repository, built into the worker so it reaches the agent in any
 * repository's worktree, where the skill itself isn't installed.
 */
// oxlint-disable-next-line typescript/triple-slash-reference -- the cli, dashboard and system harness compile this file too, and need its asset declarations
/// <reference path="./assets.d.ts" />
import skill from "../../../../../skills/upkeep-shepherd-fixing/SKILL.md" with { type: "text" };

/** The skill's body, without its front matter. */
export const fixingSkill = skill.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
