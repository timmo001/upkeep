/** What each job in the catalogue does on a worker, by job ID. */
import { attention } from "./jobs/attention";
import { assist } from "./jobs/assist";
import { attentionContext } from "./jobs/attention-context";
import { attentionReview } from "./jobs/attention-review";
import { bump } from "./jobs/bump";
import { catchUp } from "./jobs/catch-up";
import { change } from "./jobs/change";
import { ci } from "./jobs/ci";
import { command as runCommand } from "./jobs/command";
import { deps } from "./jobs/deps";
import { drift, driftReview } from "./jobs/drift";
import { branchDrift } from "./jobs/branch-drift";
import { heal } from "./jobs/heal";
import { labels } from "./jobs/labels";
import { machine } from "./jobs/machine";
import { notifications } from "./jobs/notifications";
import { releases } from "./jobs/releases";
import { report } from "./jobs/report";
import { shepherd } from "./jobs/shepherd";
import { shepherdFix } from "./jobs/shepherd-fix";
import { skillChange } from "./jobs/skill-changes";
import { proposal } from "./jobs/proposal";
import { sourceReview } from "./jobs/source-review";
import { sources, sourcesReview } from "./jobs/sources";
import { skillConsumers, skillUpdates } from "./jobs/skills";
import { stalledUpdates } from "./jobs/stalled-updates";
import { sync } from "./jobs/sync";
import { timeline } from "./jobs/timeline";
import { unreleased } from "./jobs/unreleased";
import { watch } from "./jobs/watch";
import { wiki } from "./jobs/wiki";
import { wikiSurvey } from "./jobs/wiki-survey";
import type { Handlers } from "./Worker";

export const handlers: Handlers = {
  releases: () => releases(),
  unreleased: () => unreleased(),
  watch: () => watch(),
  timeline: () => timeline(),
  attention: () => attention(),
  labels: () => labels(),
  bump: (release) => bump(release),
  heal: () => heal(),
  notifications: () => notifications(),
  "stalled-updates": () => stalledUpdates(),
  drift: () => drift(),
  "drift-review": () => driftReview(),
  sources: () => sources(),
  "sources-review": () => sourcesReview(),
  "source-review": () => sourceReview(),
  proposal: (_release, command) => proposal(command),
  "branch-drift": () => branchDrift(),
  sync: () => sync(),
  deps: () => deps(),
  ci: () => ci(),
  "skill-consumers": () => skillConsumers(),
  "skill-updates": () => skillUpdates(),
  "skill-change": (_release, command) => skillChange(command),
  wiki: () => wiki(),
  "wiki-survey": (_release, command) => wikiSurvey(command),
  change: (_release, command) => change(command),
  assist: (_release, command) => assist(command),
  "catch-up": () => catchUp(),
  report: (_release, command) => report(command),
  "attention-context": () => attentionContext(),
  "attention-review": () => attentionReview(),
  shepherd: () => shepherd(),
  "shepherd-fix": () => shepherdFix(),
  command: (_release, command) => runCommand(command),
  dotfiles: () => machine("dotfiles"),
  skills: () => machine("skills"),
  repos: () => machine("repos"),
  tools: () => machine("tools"),
  plugins: () => machine("plugins"),
  "first-party": () => machine("first-party"),
  containers: () => machine("containers"),
  gh: () => machine("gh"),
  packages: () => machine("packages"),
  system: () => machine("system"),
  clean: () => machine("clean"),
};
