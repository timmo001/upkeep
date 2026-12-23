/**
 * What a worker Upkeep starts is told above its own prompt, by role, so it
 * doesn't fill its context reading and keep compacting. A role with no entry
 * is told nothing.
 */
import type { Role } from "@upkeep/api/sessions/Schema";

export const workerNotes: Partial<Readonly<Record<Role, string>>> = {
  builder: `Keep your context small:
- Stick to one area. If the spec turns out to need more, finish yours and report the rest.
- Read the line ranges your brief names, not whole files or every drawing. In findings, read only the section that applies.
- Start writing by about 40% context. If you're still reading then, report what's left instead of reading more.
- Keep tool output short: no long logs or full test output in the conversation. \`grep\` the saved output file for the failing lines.`,
  investigator:
    "Keep your context small: read line ranges, not whole files, and `grep` saved logs and test output instead of printing them.",
};
