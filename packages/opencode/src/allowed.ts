/**
 * What a run may use. A tool, or a permission action that's no tool, that isn't
 * named here is refused, so a new one stays out until somebody adds it. Plugin
 * tools run in the server, outside a run's bwrap, so none named here may take a
 * local path that `login.ts` doesn't check.
 */

const named = (namespaces: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Object.entries(namespaces).flatMap(([namespace, tools]) =>
    tools.map((tool) => `${namespace}_${tool}`),
  );

const everyRun = new Set([
  // OpenCode's own, which the user's rules and `login.ts` still judge
  "read",
  "grep",
  "glob",
  "edit",
  "write",
  "patch",
  "apply_patch",
  "shell",
  "execute",
  "skill",
  "subagent",
  "webfetch",
  "websearch",
  "todowrite",
  "cancel",
  "opencode_models",
  ...named({
    gh: [
      "api",
      "graphql",
      "issue_comments",
      "issue_list",
      "issue_view",
      "pr_checks",
      "pr_comments",
      "pr_diff",
      "pr_list",
      "pr_review_threads",
      "pr_reviews",
      "pr_view",
      "release_download",
      "release_list",
      "release_view",
      "repo_read_file",
      "repo_view",
      "run_download",
      "run_jobs",
      "run_list",
      "run_logs",
      "run_view",
      "search_code",
      "search_issues",
    ],
    upkeep: [
      "log_read",
      "wiki_page",
      "wiki_search",
      "work_get",
      "work_list",
      "checks_fresh",
    ],
    triage: [
      "list_issues",
      "get_issue",
      "get_issue_events",
      "find_similar_issues",
    ],
  }),
]);

/**
 * For looking after a machine, so for machine care runs alone. `systemd_verify`
 * stays out: it takes unit files by path, and the shell does the same.
 */
const careRuns = new Set(
  named({
    systemd: [
      "logs",
      "timer_list",
      "unit_cat",
      "unit_list",
      "unit_show",
      "unit_status",
    ],
    dot: ["repo_list", "repo_search", "services_status"],
    pacman: ["info"],
    "system-bridge": ["get_history"],
  }),
);

/** Permission actions that are no tool's name. */
const actions = new Set(["external_directory", "shell.listed"]);

/** `gh`'s plugin asks for a download with the repository after its name. */
const downloads = /^gh\.write (?:run|release)_download(?: |$)/;

// Code Mode's `gh.pr_view` is the tool `gh_pr_view`
const flat = (name: string) => name.replaceAll(".", "_");

export const allowsTool = (tool: string, care: boolean) =>
  everyRun.has(flat(tool)) || (care && careRuns.has(flat(tool)));

export const allowsAction = (action: string, care: boolean) =>
  actions.has(action) || downloads.test(action) || allowsTool(action, care);

const instead: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:git|context)_/, "use `git` in the shell"],
  [
    /^gh_/,
    "read GitHub with the `gh` reads such as `pr_view` and `api`, and say in your report what should be posted or changed",
  ],
  [/^(?:opencode_)?worktree_/, "use `git worktree` in the shell"],
  [/^mise_/, "use `mise` in the shell"],
  [/^bun_/, "use `bun` in the shell"],
  [/^pnpm_/, "use `pnpm` in the shell"],
  [/^npm_/, "use `npm` in the shell"],
  [/^aube_/, "use `aube` in the shell"],
  [/^pitchfork_/, "use `pitchfork` in the shell"],
  [/^jobs_/, "run it in the shell"],
  [/^pacman_/, "use `pacman` in the shell"],
  // It can't read what `dot` lists them from, so it says they're not there
  [
    /^dot_repo_(?:list|search)$/,
    "work without it, as your own repository is in your folder and others can be read from GitHub with `gh`'s reads",
  ],
  // The shell reaches no user services, so `dot services status` fails there
  [/^dot_(?!services_status$)/, "use `dot` in the shell"],
  [/^systemd_verify$/, "use `systemd-analyze --user verify` in the shell"],
];

export const refusal = (name: string) => {
  const other = instead.find(([names]) => names.test(flat(name)))?.[1];

  return `Refused: a run can't use \`${name}\`; ${other ?? "work without it, and say so in your report if you needed it"}.`;
};
