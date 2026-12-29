/**
 * What counts as shipped: the policies that give each change since a
 * repository's last stable release its impact, from nothing for docs and
 * tooling to a patch for shipped content. Ported from `dot git releases` with
 * the same rules, so its hashes carry over.
 */
import { dependencyFile } from "../deps/engine/Managers.ts";
import { evidenceId, highestImpact } from "./evidence.ts";
import type {
  Fork,
  ReleaseFact,
  ReleaseFinding,
  ReleaseRepo,
  ReleaseRule,
  Versioning,
} from "./Schema.ts";

/** Bump when a policy classifies differently, so old comparisons go stale. */
export const policyVersion = 18;

export type Policy = NonNullable<ReleaseRepo["policy"]>;

/** A fact before its policy is applied: everything but the impact. */
export type Fact = ReleaseFact;

const quietPaths = [
  "**/docs",
  "**/docs/**",
  "**/doc",
  "**/doc/**",
  "**/documentation",
  "**/documentation/**",
  "**/*.md",
  "**/*.mdx",
  "**/*.rst",
  "**/[Rr][Ee][Aa][Dd][Mm][Ee]*",
  "**/mise.toml",
  "**/mise.*.toml",
  "**/.mise.toml",
  "**/.mise.*.toml",
  "**/mise.lock",
  "**/.mise.lock",
  "**/.config/mise/**",
  "**/.agents/**",
  "**/skills-lock.json",
  "**/.opencode/**",
  "**/opencode.json",
  "**/opencode.jsonc",
  "**/.claude/**",
  "**/.cursor/**",
  "**/.vscode/**",
  "**/.scripts/**",
  "**/.github/**",
  "**/hk.pkl",
  "**/hk.local.pkl",
  "**/.husky/**",
  "**/lefthook.yml",
  "**/lefthook.yaml",
  "**/.pre-commit-config.yaml",
  "**/tsconfig*.json",
  "**/oxlint.config.*",
  "**/.oxlint*",
  "**/.prettier*",
  "**/.yamllint*",
  "**/.markdownlint*",
  "**/eslint.config.*",
  "**/.eslintrc*",
  "**/.editorconfig",
  "**/.gitignore",
  "**/mlc_config.json",
  "**/pitchfork.toml",
  "**/PKGBUILD",
  "**/.mise/locks/**",
  "**/tooling.yml",
  "**/sync.json",
  "**/sync.lock.json",
  "**/Dockerfile*",
  "**/*.Dockerfile",
  "**/*.dockerfile",
  "**/Containerfile*",
  "**/.dockerignore",
  "**/.containerignore",
  "**/compose.yml",
  "**/compose.yaml",
  "**/compose.*.yml",
  "**/compose.*.yaml",
  "**/docker-compose*.yml",
  "**/docker-compose*.yaml",
  "**/.devcontainer/**",
];

const quiet: ReleaseRule = {
  paths: quietPaths,
  impact: "none",
  reason: "Documentation, development tooling and container files are quiet",
};

const omarchyPluginPaths = ["**/omarchy-plugin", "**/omarchy-plugin/**"];

const omarchyPlugin: ReleaseRule = {
  paths: omarchyPluginPaths,
  impact: "none",
  reason: "Omarchy plugin is published separately and pinned by commit",
};

const opencodePluginPaths = ["**/opencode-plugin", "**/opencode-plugin/**"];

const opencodePlugin: ReleaseRule = {
  paths: opencodePluginPaths,
  impact: "none",
  reason: "OpenCode plugin loads from the default branch, not a release",
};

/** Build dependencies whose output System Bridge ships. */
export const systemBridgeBuildDependencies: ReadonlyArray<string> = [
  "vite",
  "@tailwindcss/vite",
  "tailwindcss",
  "@tailwindcss/node",
  "@tailwindcss/oxide",
  "postcss",
];

const glob = (pattern: string, path: string) =>
  new Bun.Glob(pattern).match(path);

/** A commit as {@link dependencyUpdate} reads it. */
export interface Commit {
  readonly author: string;
  readonly subject: string;
  /** Who its `Co-authored-by` trailers name. */
  readonly coAuthors: ReadonlyArray<string>;
  /** Whether it carries an `Upkeep-Run` trailer. */
  readonly upkeepRun: boolean;
  readonly paths: ReadonlyArray<string>;
  readonly movesSubmodule: boolean;
}

const updateBots = /^(renovate|dependabot)\[bot\]$/;

/**
 * Subjects only a dependency update has: a move to a version or digest, as
 * Upkeep and Renovate write them (`[Pin-only] ` and all), lockfile
 * maintenance, a pin, a replacement to a version, Dependabot's bumps and
 * conventional `deps` commits.
 */
const updateSubjects = [
  /^(\[[^\]]+\] )?Update .+ (to (v\d|\d+\.\d)|digest to [0-9a-f]{7,}\b)/,
  /^Lock file maintenance\b/,
  /^Pin (dependencies\b|.+ to (v?\d|[0-9a-f]{7,}\b))/,
  /^Replace .+ with \S+ \S*\d/,
  /^Bump .+ from \S+ to \S/,
  /^(chore|fix|build)\(deps(-dev)?\):/,
];

/** Upkeep's grouped updates and its moves of one package to a version. */
const ownSubjects = /^(Update |Bump \S+ to \S*\d)/;

const code =
  /\.([cm]?[jt]sx?|py|go|rs|sh|c|h|cc|cpp|hpp|java|kt|swift|qml|svelte|vue|astro|s?css|html|rb|php|lua)$/;

// ha-overlay-effects checks its built bundle in under its integration's www
const built =
  /(^|\/)(dist|generated|__generated__|vendor)\/|\.generated\.|\.min\.|^custom_components\/overlay_effects\/www\//;

/** Whether a path is code someone wrote for what's shipped. */
const sourceFile = (path: string) =>
  code.test(path) &&
  !built.test(path) &&
  !dependencyFile(path) &&
  ![
    ...quietPaths,
    ...omarchyPluginPaths,
    ...opencodePluginPaths,
    ...testPaths,
  ].some((pattern) => glob(pattern, path));

/**
 * Whether a commit is a dependency update: Renovate's or Dependabot's, or one
 * whose subject says so. A group's commit, such as `Update Effect`, names no
 * version, and other work writes such subjects too, so it counts only when
 * Upkeep or an App's bot made it, it moves a submodule or touches a
 * dependency file, and it changes no source.
 */
export const dependencyUpdate = (commit: Commit) =>
  updateBots.test(commit.author) ||
  updateSubjects.some((pattern) => pattern.test(commit.subject)) ||
  (ownSubjects.test(commit.subject) &&
    (commit.upkeepRun ||
      commit.coAuthors.some((who) => /^\S+\[bot\] </.test(who))) &&
    (commit.movesSubmodule || commit.paths.some(dependencyFile)) &&
    !commit.paths.some(sourceFile));

/**
 * Whether a path is tooling or a product published on its own, which counts
 * as a file change but isn't read for dependencies.
 */
export const separatelyPublished = (path: string, policy: Policy) =>
  [...quietPaths, ...omarchyPluginPaths, ...opencodePluginPaths].some(
    (pattern) => glob(pattern, path),
  ) ||
  (policy === "system-bridge" && (path === "docs" || path.startsWith("docs/")));

const testPaths = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*_test.go",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/testdata/**",
];

const tests: ReleaseRule = {
  paths: testPaths,
  impact: "none",
  reason: "Tests are not shipped",
};

const dependencies: ReadonlyArray<ReleaseRule> = [
  {
    roles: ["runtime", "build"],
    impact: "none",
    reason: "Dependency updates are quiet",
  },
  {
    roles: ["peer"],
    impact: "none",
    reason: "Peer requirement updates are quiet",
  },
  {
    roles: ["development"],
    impact: "none",
    reason: "Development-only dependency changed",
  },
];

const presets: Record<Policy, ReadonlyArray<ReleaseRule>> = {
  application: [
    quiet,
    omarchyPlugin,
    opencodePlugin,
    tests,
    ...dependencies,
    {
      paths: [
        "**/test_*.py",
        "**/*_test.py",
        "**/docs/**",
        "**/AGENTS.md",
        "**/CLAUDE.md",
        "**/README*",
        "**/CHANGELOG*",
        ".agents/**",
        ".cursor/**",
        ".vscode/**",
        ".github/workflows/**",
        ".github/ISSUE_TEMPLATE/**",
        ".github/PULL_REQUEST_TEMPLATE*",
        "**/eslint*",
        "**/.prettier*",
        "**/.oxlint*",
        "**/.golangci*",
        "**/.markdownlint*",
        "**/.yamllint*",
        "**/ruff.toml",
        "**/.ruff.toml",
        "**/pytest.ini",
        "**/renovate.json*",
        "**/opencode.json*",
        "pitchfork.toml",
      ],
      impact: "none",
      reason:
        "Tests, documentation, agent configuration or lint/CI-only change",
    },
    {
      impact: "patch",
      reason:
        "Shipped application content, build or package definition changed",
    },
  ],
  "oxlint-rules": [
    quiet,
    omarchyPlugin,
    opencodePlugin,
    tests,
    ...dependencies,
    {
      paths: ["vendor/anti-slop/src/**", "vendor/anti-slop/LICENSE"],
      impact: "patch",
      reason: "Upstream shipped rule content changed",
    },
    {
      submodules: ["vendor/anti-slop"],
      impact: "none",
      reason:
        "Upstream change outside shipped content; inspect the pin and upstream findings",
    },
    {
      paths: [
        ".github/**",
        ".agents/**",
        "tests/**",
        "tsconfig.json",
        "renovate.json",
        ".prettier*",
        ".oxlint*",
        "scripts/test.ts",
      ],
      impact: "none",
      reason: "Development tooling or CI-only change",
    },
    {
      paths: [
        "src/**",
        "dist/**",
        "skills/**",
        "scripts/build.ts",
        "README.md",
        "LICENSE",
        "THIRD_PARTY_NOTICES.md",
        "package.json",
      ],
      impact: "patch",
      reason: "Shipped package content or build definition changed",
    },
  ],
  "system-bridge": [
    quiet,
    omarchyPlugin,
    opencodePlugin,
    {
      paths: ["docs/**"],
      impact: "none",
      reason: "Separately deployed docs",
    },
    {
      paths: ["nix/package.nix"],
      impact: "none",
      reason:
        "Nix package hashes follow the lockfile; Nix builds from a commit",
    },
    tests,
    {
      dependencies: [
        "github.com/stretchr/testify",
        "github.com/davecgh/go-spew",
        "github.com/pmezard/go-difflib",
      ],
      impact: "none",
      reason: "Go test support dependency changed",
    },
    ...dependencies,
    {
      paths: [".resources/**"],
      impact: "patch",
      reason: "Shipped package content changed",
    },
    {
      paths: [
        ".github/**",
        ".agents/**",
        ".cursor/**",
        ".vscode/**",
        "docs/**",
        "**/eslint*",
        "**/.prettier*",
        "**/tsconfig*",
        ".golangci.yml",
        ".markdownlint*",
        ".yamllint*",
        "renovate.json",
        "opencode.json",
        "pitchfork.toml",
        "README.md",
        "AGENTS.md",
        "CLAUDE.md",
        "package.json",
        "mise.lock",
        "build/**",
        "Dockerfile*",
        "go.mod",
        "go.sum",
      ],
      impact: "none",
      reason: "Documentation, dependency, build tooling or CI-only change",
    },
    {
      paths: ["connector/**"],
      impact: "patch",
      reason: "Published Effect connector changed",
    },
    {
      paths: ["**/*.go", "web-client/**", "tui/**", "mise.toml", "LICENSE"],
      impact: "patch",
      reason:
        "Shipped application, embedded client, TUI or package content changed",
    },
  ],
};

/**
 * Whether a rule matches a change. Commit subjects only count when a rule
 * names them, never from ordinary commit prose.
 */
export const matches = (rule: ReleaseRule, fact: Fact) =>
  (rule.paths === undefined ||
    rule.paths.some(
      (pattern) =>
        glob(pattern, fact.path) ||
        (fact.previousPath !== null && glob(pattern, fact.previousPath)),
    )) &&
  (rule.changeTypes === undefined ||
    rule.changeTypes.includes(fact.changeType)) &&
  (rule.dependencies === undefined ||
    (fact.dependency !== null &&
      rule.dependencies.includes(fact.dependency))) &&
  (rule.roles === undefined ||
    (fact.role !== null && rule.roles.includes(fact.role))) &&
  (rule.submodules === undefined ||
    (fact.submodule !== null && rule.submodules.includes(fact.submodule))) &&
  (rule.subjects === undefined ||
    rule.subjects.some((pattern) =>
      (fact.subjects ?? (fact.subject === null ? [] : [fact.subject])).some(
        (subject) => new RegExp(pattern).test(subject),
      ),
    ));

/** A repository's settings with every default filled in. */
export interface Settings {
  readonly policy: Policy;
  readonly versioning: Versioning;
  readonly fork: Fork | null;
  readonly sourceMinorThreshold: number | undefined;
  readonly sourceExcludes: ReadonlyArray<string>;
  readonly overrides: ReadonlyArray<ReleaseRule>;
}

/** The defaults for what a repository's settings leave out. */
export const settingsOf = (repo: ReleaseRepo | undefined): Settings => ({
  policy: repo?.policy ?? "application",
  versioning: repo?.versioning ?? "semver",
  fork: repo?.fork ?? null,
  sourceMinorThreshold: repo?.sourceMinorThreshold,
  sourceExcludes: repo?.sourceExcludes ?? [],
  overrides: repo?.overrides ?? [],
});

/**
 * The identity of a repository's policy and settings, which a comparison
 * records, so one made under others shows as stale.
 */
export const policyId = (settings: Settings) =>
  evidenceId([
    policyVersion,
    settings.policy,
    settings.overrides.map((rule) => {
      // The key keeps dot's name, so the hashes carry over
      const { changeTypes, ...rest } = rule;

      return changeTypes === undefined
        ? rest
        : { ...rest, change_types: changeTypes };
    }),
    settings.sourceExcludes,
    settings.sourceMinorThreshold ?? null,
    settings.versioning,
    ...(settings.fork === null ? [] : [settings.fork]),
  ]);

/**
 * Give every change its impact: the first override that matches, or else
 * the policy's first rule, taking the higher of a renamed file's two paths.
 * A checksum or a submodule pin is quiet on its own; its upstream changes
 * carry the impact. A path only dependency updates touched is quiet too,
 * generated files and workflow pins included, unless an override that names
 * commit subjects says otherwise. Quiet and incomplete changes are kept for
 * the page. Over the size threshold, shipped source changes suggest a minor
 * release.
 */
export const classify = (
  facts: ReadonlyArray<Fact>,
  settings: Settings,
  updatesOnly: ReadonlySet<string> = new Set(),
): Array<ReleaseFinding> => {
  const findings = facts.map((fact): ReleaseFinding => {
    const override = settings.overrides.find((rule) => matches(rule, fact));

    if (
      override?.subjects === undefined &&
      fact.submodule === null &&
      [fact.path, fact.previousPath].every(
        (path) => path === null || updatesOnly.has(path),
      )
    )
      return {
        ...fact,
        automaticImpact: "none",
        impact: "none",
        reason: "Only dependency updates changed this since the release",
        reviewed: false,
      };

    const endpoints = [
      fact.path,
      ...(fact.previousPath === null ? [] : [fact.previousPath]),
    ].map((path) => {
      const match = presets[settings.policy].find((rule) =>
        matches(rule, { ...fact, path, previousPath: null }),
      );

      return {
        impact: match?.impact ?? "patch",
        reason: match?.reason ?? "Policy default: patch; review this change",
      };
    });

    const affected = highestImpact(endpoints.map(({ impact }) => impact));
    const match = endpoints.find(({ impact }) => impact === affected);
    const quietEvidence = fact.kind === "checksum" || fact.kind === "submodule";
    const impact = override?.impact ?? (quietEvidence ? "none" : affected);

    return {
      ...fact,
      automaticImpact: impact,
      impact,
      reason:
        override?.reason ??
        (quietEvidence
          ? fact.kind === "checksum"
            ? "Checksum or lock metadata only; package resolution unchanged"
            : "Pin changed; upstream net findings determine impact"
          : (match?.reason ?? "Policy default: patch; review this change")),
      reviewed: false,
    };
  });

  const threshold = settings.sourceMinorThreshold;

  if (threshold === undefined) return findings;

  const source = new Set(
    findings.filter(
      (finding) =>
        finding.kind === "file" &&
        finding.complete &&
        finding.automaticImpact !== "none" &&
        !/(^|\/)(package\.json|bun\.lockb?|go\.mod|go\.sum)$/.test(
          finding.path,
        ) &&
        !settings.overrides.some((rule) => matches(rule, finding)) &&
        [finding.path, finding.previousPath].some(
          (path) =>
            path !== null &&
            !settings.sourceExcludes.some((pattern) => glob(pattern, path)),
        ),
    ),
  );

  const changedLines = [...source].reduce(
    (total, finding) => total + (finding.changedLines ?? 0),
    0,
  );

  if (changedLines <= threshold) return findings;

  return findings.map((finding) =>
    source.has(finding) && (finding.changedLines ?? 0) > 0
      ? {
          ...finding,
          automaticImpact: "minor",
          impact: "minor",
          reason: `Source size heuristic: ${changedLines} added/deleted lines across non-excluded shipped source (over ${threshold})`,
        }
      : finding,
  );
};
