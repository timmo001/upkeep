/**
 * The approved model list for each role, from the table in `spec/models.md`.
 * It's what `profiles()` answers until he changes it: today's first choice,
 * then a second to move to. No model ever picks another at runtime.
 */
import { Schema } from "effect";
import type { Profiles } from "@upkeep/api/infra/Schema";
import { Profile } from "@upkeep/api/sessions/Schema";

const profile = Schema.decodeUnknownSync(Profile);

export const defaultProfiles: Profiles = {
  roles: {
    coordinator: [
      profile("github-copilot/claude-opus-5.5#high"),
      profile("claude-agent/opus#high"),
    ],
    researcher: [
      profile("github-copilot/gemini-4-neon#high"),
      profile("github-copilot/claude-opus-5.5#high"),
    ],
    investigator: [
      profile("github-copilot/claude-opus-5.5#high"),
      profile("claude-agent/opus#high"),
    ],
    builder: [
      profile("github-copilot/claude-sonnet-5.6#high"),
      profile("github-copilot/claude-opus-5.5#high"),
    ],
    reviewer: [
      profile("github-copilot/gemini-4-neon#medium"),
      profile("github-copilot/gpt-6.3-astra#medium"),
    ],
    quick: [
      profile("github-copilot/claude-sonnet-5.6#high"),
      profile("github-copilot/claude-haiku-5.5"),
    ],
  },
  coordinators: {},
  repos: {},
};
