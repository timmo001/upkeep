/**
 * The approved model profile for each role, from the table in
 * `spec/models.md`. It's what `profiles()` answers until he changes it; no
 * model ever picks another at runtime.
 */
import { Schema } from "effect";
import type { Profiles } from "@upkeep/api/infra/Schema";
import { Profile } from "@upkeep/api/sessions/Schema";

const profile = Schema.decodeUnknownSync(Profile);

export const defaultProfiles: Profiles = {
  roles: {
    coordinator: profile("github-copilot/claude-opus-5.5#high"),
    researcher: profile("github-copilot/gemini-4-neon#high"),
    investigator: profile("github-copilot/claude-opus-5.5#high"),
    builder: profile("github-copilot/claude-sonnet-5.5#high"),
    reviewer: profile("github-copilot/gemini-4-neon#medium"),
    quick: profile("github-copilot/claude-sonnet-5.5#high"),
  },
  coordinators: {},
};
