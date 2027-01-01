/**
 * The files a dependency run looks at. The `deps` step's engine reads the
 * manifests, and the events Worker says whether a push changed any of these
 * (`Event.dependencies`), as one that didn't has nothing for a run to find.
 */

/** Where Renovate looks for a repository's config, in its order. */
export const configFiles: ReadonlyArray<string> = [
  "renovate.json",
  "renovate.json5",
  ".github/renovate.json",
  ".github/renovate.json5",
  ".gitlab/renovate.json",
  ".gitlab/renovate.json5",
  ".renovaterc",
  ".renovaterc.json",
  ".renovaterc.json5",
];

/** Files each manager reads, as Renovate's default managerFilePatterns. */
export const filePatterns = {
  npm: ["/(^|/)package\\.json$/"],
  mise: [
    "/(^|/)\\.?mise\\.toml$/",
    "/(^|/)\\.?mise/config\\.toml$/",
    "/(^|/)\\.config/mise\\.toml$/",
    "/(^|/)\\.config/mise/config\\.toml$/",
    "/(^|/)\\.rtx\\.toml$/",
  ],
  "github-actions": [
    "/(^|/)(workflow-templates|\\.(?:github|gitea|forgejo)/(?:workflows|actions))/.+\\.ya?ml$/",
    "/(^|/)action\\.ya?ml$/",
  ],
  "git-submodules": ["/(^|/)\\.gitmodules$/"],
  dockerfile: [
    "/(^|/|\\.)([Dd]ocker|[Cc]ontainer)file$/",
    "/(^|/)([Dd]ocker|[Cc]ontainer)file[^/]*$/",
  ],
  "docker-compose": ["/(^|/)(?:docker-)?compose[^/]*\\.ya?ml$/"],
  gomod: ["/(^|/)go\\.mod$/"],
  gradle: ["/\\.gradle(\\.kts)?$/"],
  pip_requirements: ["/(^|/)[\\w-]*requirements([-._]\\w+)?\\.(txt|pip)$/"],
  pep621: ["/(^|/)pyproject\\.toml$/"],
};

const manifests = Object.values(filePatterns)
  .flat()
  .map((pattern) => new RegExp(pattern.slice(1, -1)));

const lockfiles =
  /(^|\/)(bun\.lockb?|uv\.lock|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|\.?mise(\.[\w-]+)?\.lock)$/;

/** Whether a path is a manifest, a lockfile or the updater's config. */
export const dependencyPath = (path: string) =>
  configFiles.includes(path) ||
  lockfiles.test(path) ||
  manifests.some((pattern) => pattern.test(path));
