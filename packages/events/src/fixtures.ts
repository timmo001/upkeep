/**
 * Recorded GitHub deliveries for the slimmer's tests: the shapes GitHub sends
 * for a push (with and without Upkeep's trailer), a workflow run red and
 * green, a pull request, a release and a check suite, trimmed to a few
 * fields beside the ones Upkeep reads, and padded with a marker no slimmed
 * event may carry, as a real body is far larger than what's kept.
 */

/** In every body, where the slimmer must never copy it from. */
export const noise = "NOISE-never-queued";

const sender = {
  login: "timmo001",
  id: 1,
  type: "User",
  node_id: noise,
  site_admin: false,
};

const repository = {
  id: 7,
  name: "upkeep",
  full_name: "timmo001/upkeep",
  default_branch: "main",
  description: noise,
  private: false,
};

export const heads = {
  main: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  feature: "0123456789abcdef0123456789abcdef01234567",
} as const;

export interface Recorded {
  readonly id: string;
  readonly event: string;
  readonly body: string;
}

export const pushWithTrailer: Recorded = {
  id: "d-push-trailer",
  event: "push",
  body: JSON.stringify({
    ref: "refs/heads/main",
    before: noise,
    after: heads.main,
    deleted: false,
    head_commit: {
      id: heads.main,
      message: "Bump groundwork to 0.86.0\n\nUpkeep-Run: run_01",
      author: { name: noise },
    },
    commits: [{ id: heads.main, message: noise, added: [noise] }],
    repository,
    sender,
  }),
};

export const pushWithoutTrailer: Recorded = {
  id: "d-push-plain",
  event: "push",
  body: JSON.stringify({
    ref: "refs/heads/feature/events",
    after: heads.feature,
    head_commit: {
      id: heads.feature,
      message:
        "Fix the queue\n\nUpkeep-Run: run_02 is a run this message mentions\n\nSigned-off-by: Someone",
    },
    commits: [{ id: heads.feature, message: noise }],
    repository,
    sender,
  }),
};

export const workflowRunRed: Recorded = {
  id: "d-run-red",
  event: "workflow_run",
  body: JSON.stringify({
    action: "completed",
    workflow_run: {
      id: 99,
      name: "CI",
      head_sha: heads.main,
      head_branch: "main",
      conclusion: "failure",
      html_url: "https://github.com/timmo001/upkeep/actions/runs/99",
      display_title: noise,
    },
    repository,
    sender: { ...sender, login: "github-actions[bot]", type: "Bot" },
  }),
};

export const workflowRunGreenOnFeature: Recorded = {
  id: "d-run-green",
  event: "workflow_run",
  body: JSON.stringify({
    action: "completed",
    workflow_run: {
      id: 100,
      name: "CI",
      head_sha: heads.feature,
      head_branch: "feature/events",
      conclusion: "success",
      html_url: "https://github.com/timmo001/upkeep/actions/runs/100",
    },
    repository,
    sender,
  }),
};

export const pullRequestOpened: Recorded = {
  id: "d-pr",
  event: "pull_request",
  body: JSON.stringify({
    action: "opened",
    number: 42,
    pull_request: {
      number: 42,
      title: noise,
      body: noise,
      html_url: "https://github.com/timmo001/upkeep/pull/42",
      head: { ref: "feature/events", sha: heads.feature, label: noise },
      base: { ref: "main" },
    },
    repository,
    sender,
  }),
};

export const releasePublished: Recorded = {
  id: "d-release",
  event: "release",
  body: JSON.stringify({
    action: "published",
    release: {
      tag_name: "v1.4.0",
      html_url: "https://github.com/timmo001/upkeep/releases/tag/v1.4.0",
      body: noise,
    },
    repository,
    sender,
  }),
};

export const checkSuiteFailed: Recorded = {
  id: "d-suite",
  event: "check_suite",
  body: JSON.stringify({
    action: "completed",
    check_suite: {
      id: 5,
      head_sha: heads.main,
      head_branch: "main",
      conclusion: "failure",
      app: { name: noise },
    },
    repository,
    sender,
  }),
};
