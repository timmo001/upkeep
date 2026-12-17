/**
 * The worker's own settings, read from a JSON file: `$UPKEEP_CONFIG`, or
 * `upkeep/config.json` in the XDG config directory. It holds what can't be
 * derived, such as the checks of a repository that doesn't follow
 * groundwork's tasks. A missing file means every default.
 */
import { Catalogue, Domain } from "@upkeep/api";
import {
  Config,
  Cron,
  DateTime,
  Effect,
  FileSystem,
  Result,
  Schema,
} from "effect";
import { Rule } from "./deps/Policy";

/** How the bump job treats one consumer. */
const BumpRepo = Schema.Struct({
  /** Shell commands run before a push, in place of `mise run check` and `build`. */
  checks: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Shell commands that rebuild committed files from the dependencies, such
   * as `mise run bundle`, run after an install and before the checks. The
   * tracked files they change go in the update's commit.
   */
  generate: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Opt in to regression checks: an update whose version change or release
   * notes say it could change how the app looks or behaves runs `commands`
   * before the push, in place of the repository's mise `regression` task. With
   * neither, the update is held and handed to an agent.
   */
  regression: Schema.optionalKey(
    Schema.Struct({
      commands: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});

/**
 * Where heal and regression check decisions are made: any TypeSafe System
 * One API at `url`, with `$UPKEEP_DECISION_API_KEY` when it needs one, Clef on
 * Cloudflare Workers AI with `$CLOUDFLARE_ACCOUNT_ID` and
 * `$CLOUDFLARE_API_TOKEN`, or an LLM through OpenCode, `provider/model#variant`,
 * which needs no decision model at all.
 */
const DecisionModel = Schema.Union([
  Schema.Struct({
    provider: Schema.Literal("typesafe"),
    url: Schema.String,
    model: Schema.String,
  }),
  Schema.Struct({
    provider: Schema.Literal("opencode"),
    model: Schema.String,
  }),
  Schema.Struct({
    provider: Schema.Literal("cloudflare"),
    model: Schema.String,
  }),
]);

export type DecisionModel = typeof DecisionModel.Type;

/** An OpenCode model and variant a heal can hand a fix to, and when to. */
const Agent = Schema.Struct({
  model: Schema.String,
  variant: Schema.optionalKey(Schema.String),
  /** What it's called where people see it, such as a bot's signature. */
  name: Schema.optionalKey(Schema.String),
  /** What it's for, which the decision model reads to pick one. */
  for: Schema.String,
});

export type Agent = typeof Agent.Type;

/** What the attention job reads beyond what involves you, and how it sorts it. */
const Attention = Schema.Struct({
  /**
   * More GitHub searches to follow, such as an area of a project you work
   * in. `{since}` is replaced with the date `staleDays` ago.
   */
  searches: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * GitHub searches whose pull requests join only when they're in the review
   * queue, ready to approve or needing your review, such as every open one
   * on a busy repository. `{since}` works as in `searches`.
   */
  reviewSearches: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Labels whose items come first in the review queue, most important
   * first, matched without regard to case.
   */
  priorityLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Sites whose items are work rather than personal, such as
   * `github.com/some-org` or `*.example.com`.
   */
  work: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Sites to leave out, in the same form. */
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Personal work that touches work, shown under Personal and folded away
   * under Work: `sites` in the same form as `work`, and `codeowners`,
   * repositories such as `home-assistant/core` whose CODEOWNERS file names
   * you, whose `integration: <name>` labels then count across their
   * organisation, and whose open items are searched for.
   */
  crossover: Schema.optionalKey(
    Schema.Struct({
      sites: Schema.optionalKey(Schema.Array(Schema.String)),
      codeowners: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  /**
   * Labels whose pull requests and issues are left out, such as `wontfix`,
   * matched without regard to case.
   */
  ignoreLabels: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Days without activity before your own item is going stale, 14 by default. */
  staleDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * A command that says whether it's work time, printing `{ "work": true }`,
   * so the page opens on work or personal to match.
   */
  workTime: Schema.optionalKey(
    Schema.Struct({
      command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    }),
  ),
  /**
   * The OpenCode model and variant the context agent runs on, best a quick
   * one; the first of `heal.agents` by default.
   */
  agent: Schema.optionalKey(
    Schema.Struct({
      model: Schema.String,
      variant: Schema.optionalKey(Schema.String),
    }),
  ),
  /**
   * How this worker opens an agent for you from the Attention page, which it
   * offers only with this set. `command` runs in the checkout with `{brief}`
   * (the brief's file), `{directory}`, `{repo}` (`owner/name`), `{name}` (the
   * name `names` gives it, or the repository's own) and `{title}` replaced.
   * The checkout is the one `names` gives, where it prints a `path`, or else
   * from `directory`, where your checkouts are, with `{owner}` and `{name}`;
   * one that isn't there yet is cloned there.
   */
  launch: Schema.optionalKey(
    Schema.Struct({
      command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
      directory: Schema.optionalKey(Schema.String),
    }),
  ),
  /**
   * How this worker opens a pull request's review in Plannotator for you,
   * from its Attention page, which it offers only with this set. `command`
   * runs in your home directory with `{url}` (the pull request's page),
   * `{repo}` (`owner/name`), `{number}` and `{name}` (the name `names` gives
   * the repository, or its own) replaced, such as opening
   * `plannotator review {url}` in a terminal pane. It's left running.
   */
  review: Schema.optionalKey(
    Schema.Struct({
      command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    }),
  ),
});

export type Attention = typeof Attention.Type;

/**
 * An area of the Catch up page: the repositories it covers, narrowed by
 * labels, by the paths a pull request touches, or by what the decision model
 * makes of it, plus searches whose hits join it wherever they are.
 */
const CatchUpArea = Schema.Struct({
  name: Schema.String,
  context: Domain.CatchUpContext,
  repos: Schema.Array(Schema.String),
  /** Labels an item needs one of, matched without regard to case. */
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Path prefixes a pull request must touch one of, read from its files. */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * GitHub searches whose hits join the area, such as a label or a phrase in
   * a project you don't track. `{since}` is replaced with the earlier mark's
   * date.
   */
  searches: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What the area is about, for the decision model to keep only what fits. */
  about: Schema.optionalKey(Schema.String),
  /** How likely, from 0 to 1, an item must be about it to stay; 0.5 by default. */
  min: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
});

export type CatchUpArea = typeof CatchUpArea.Type;

/** What the catch-up job sorts into areas, and which runs this worker takes. */
const CatchUp = Schema.Struct({
  areas: Schema.optionalKey(Schema.Array(CatchUpArea)),
  /** Repositories whose reviews come first in Needs doing now. */
  priorityRepos: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * How many repositories use a repository before it's an area of its own
   * rather than joining theirs, 8 by default.
   */
  hubAt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(1))),
  /**
   * Which scheduled runs this worker takes: `first`, or `fallback` once the
   * first has had 15 minutes. Without it, only those asked of it, or of any
   * worker.
   */
  schedule: Schema.optionalKey(Schema.Literals(["first", "fallback"])),
});

export type CatchUp = typeof CatchUp.Type;

/**
 * A rule that sets the impact of the changes it matches, ahead of the
 * policy's own. Fields are ANDed, the values in one ORed.
 */
const ReleaseRule = Schema.Struct({
  /** Globs of repository paths, matching a renamed file's old path too. */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  changeTypes: Schema.optionalKey(
    Schema.Array(Schema.Literals(["added", "modified", "deleted", "renamed"])),
  ),
  /** Dependency names, exactly. */
  dependencies: Schema.optionalKey(Schema.Array(Schema.String)),
  roles: Schema.optionalKey(Schema.Array(Domain.DependencyRole)),
  /** Submodule paths. */
  submodules: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Regular expressions for the subjects of the commits behind a change. */
  subjects: Schema.optionalKey(Schema.Array(Schema.String)),
  impact: Domain.Impact,
  reason: Schema.String,
});

export type ReleaseRule = typeof ReleaseRule.Type;

/** How the unreleased job reads one repository. */
const ReleaseRepo = Schema.Struct({
  /** The branch to compare with its last stable release; the default branch by default. */
  branch: Schema.optionalKey(Schema.String),
  /** What counts as shipped: `application` by default. */
  policy: Schema.optionalKey(
    Schema.Literals(["application", "oxlint-rules", "system-bridge"]),
  ),
  /** How releases are numbered: `semver` by default. */
  versioning: Schema.optionalKey(Domain.Versioning),
  /**
   * For `fork` and `fork-base-js`: the upstream, as `owner/name`, whose
   * plain SemVer tags (or merged `package.json`) give the base version, and
   * the suffix the fork's own releases count under.
   */
  fork: Schema.optionalKey(
    Schema.Struct({
      upstream: Schema.String.check(
        Schema.isPattern(
          /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/,
        ),
      ),
      suffix: Schema.String.check(
        Schema.isPattern(/^(?![0-9]+$)[0-9A-Za-z-]+$/),
      ),
    }),
  ),
  /**
   * Changed lines of shipped source above which a release is suggested as
   * minor; off without it.
   */
  sourceMinorThreshold: Schema.optionalKey(Schema.Finite),
  /** Globs left out of that count. */
  sourceExcludes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Rules applied before the policy's own, the first match winning. */
  overrides: Schema.optionalKey(Schema.Array(ReleaseRule)),
  /**
   * Whether a suggested release needs you, through `notify`, and from what
   * impact; on, from `patch`, by default.
   */
  notify: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      minimumImpact: Schema.optionalKey(Domain.Impact),
    }),
  ),
}).check(
  Schema.makeFilter((repo) =>
    (repo.versioning === "fork" || repo.versioning === "fork-base-js") &&
    repo.fork === undefined
      ? `versioning ${repo.versioning} needs fork.upstream and fork.suffix`
      : undefined,
  ),
);

export type ReleaseRepo = typeof ReleaseRepo.Type;

/**
 * How this worker tells you something new needs you, such as a heal that
 * asked, a parked job, a skill change waiting, a new item in the Attention
 * page's Needs you or a coordinator task waiting on you. `command` runs once
 * for each, with `{title}` and `{url}` (its dashboard page) replaced, such as
 * `notify-send`. `dashboard` is where the pages are, `$UPKEEP_SERVER` by
 * default; set it to the Home Assistant sidebar's address to open them there.
 */
const Notify = Schema.Struct({
  command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  dashboard: Schema.optionalKey(Schema.String),
  /**
   * How to ask you something with buttons, such as which setting someone
   * else's pull request gets in Shepherd. `command` runs once for each
   * question and stays until you answer, with `{title}`, `{body}` and
   * `{url}` replaced, and an argument that's exactly `{actions}` replaced by
   * `action` once for each button, with `{key}` and `{label}` filled in. It
   * prints the key of the button pressed, and nothing when the question was
   * closed, which asks again in half an hour, unless it closed itself once
   * its time ran out. For `notify-send`:
   * `["notify-send", "--wait", "--urgency=critical", "{actions}", "{title}", "{body}"]`
   * with `["--action={key}={label}"]`. Without it, `command` tells you once
   * and the dashboard has the buttons.
   */
  ask: Schema.optionalKey(
    Schema.Struct({
      command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
      action: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    }),
  ),
  /**
   * Which kinds of notification this worker tells you about and how long
   * each stays, as each device's Notifications settings in the dashboard do:
   * a kind left out takes its default. Permission prompts and questions with
   * buttons (`ask`) are on and close after 4 hours; the status updates (Needs
   * you items, tasks that need you, and Inbox threads, which have no buttons
   * here) are off and close after 15 minutes once turned on. The close time
   * reaches `command` and `ask.command` as `{expire}` in milliseconds and
   * `{expireSeconds}`, and `notify-send` gets `--expire-time` by itself.
   */
  categories: Schema.optionalKey(Domain.NotificationSettings),
});

export type Notify = typeof Notify.Type;

/** A time of day on the worker's clock, `HH:MM`. */
const TimeOfDay = Schema.String.check(
  Schema.isPattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
);

/**
 * Hours the worker rests, such as overnight: from `start` until `end`, on its
 * own clock, wrapping past midnight when `end` is earlier. It takes no new
 * runs then except what the dashboard asks for, and holds its notifications.
 */
const QuietHours = Schema.Struct({ start: TimeOfDay, end: TimeOfDay });

export type QuietHours = typeof QuietHours.Type;

/** A cron expression, checked when the settings are read. */
const CronString = Schema.String.check(
  Schema.makeFilter((cron) =>
    Result.isFailure(Cron.parse(cron))
      ? `${cron} isn't a cron expression`
      : undefined,
  ),
);

/**
 * The `dot up` stages this worker keeps current. Every stage but the opt-in
 * ones by default. `only` takes no other jobs, for a machine that should only
 * keep itself current. `schedules` moves a stage to another cron on this
 * worker only. The stages, `only` and the schedules are read once at start,
 * so a change to them needs a restart.
 */
const Machine = Schema.Struct({
  only: Schema.optionalKey(Schema.Boolean),
  stages: Schema.optionalKey(Schema.Array(Catalogue.Stage)),
  schedules: Schema.optionalKey(
    Schema.Record(Catalogue.Stage, Schema.optionalKey(CronString)),
  ),
  /**
   * What runs `up <stage> --json`, `["dot"]` by default. An `ssh` prefix,
   * such as `["ssh", "box", "dot"]`, keeps another machine current.
   */
  command: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  /**
   * What an outdated worker runs to catch up with the server, in place of
   * `dot up first-party`, such as `["mise", "upgrade", "github:timmo001/upkeep"]`.
   * Once it succeeds the worker drains and exits, so its service restarts it
   * on the new binary.
   */
  selfUpdate: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
});

export type Machine = typeof Machine.Type;

/**
 * The jobs other than machine jobs this worker takes, by ID, such as
 * `["command"]` for a machine that only answers the dashboard while another
 * does the background work. Every one by default; `machine.only` takes none.
 * Read once at start, so a change needs a restart.
 */
const SharedJobs = Schema.Array(Schema.String).check(
  Schema.makeFilter((ids) => {
    const unknown = ids.filter(
      (id) =>
        !Catalogue.jobs.some((job) => job.id === id && job.stage === undefined),
    );

    return unknown.length > 0
      ? `${unknown.join(", ")} isn't a job other than a machine job`
      : undefined;
  }),
);

export type SharedJobs = typeof SharedJobs.Type;

export const Settings = Schema.Struct({
  /**
   * Where the dashboard's pages are, for the links a worker puts in reports
   * and Inbox messages. It beats `notify.dashboard` and `$UPKEEP_DASHBOARD_URL`,
   * and lets a headless worker that reaches the server on `127.0.0.1` give a
   * link that works from elsewhere, without a `notify` command.
   */
  dashboard: Schema.optionalKey(Schema.String),
  attention: Schema.optionalKey(Attention),
  catchUp: Schema.optionalKey(CatchUp),
  notify: Schema.optionalKey(Notify),
  /**
   * Shepherd acts on what you, people with write access, Copilot and the
   * bots in `trusted` (by login) say on its pull requests, and only shows
   * what anyone else says.
   */
  shepherd: Schema.optionalKey(
    Schema.Struct({
      trusted: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * The OpenCode model and variant every fix's agent runs on, a copy of
       * your session too. Without it, a copy keeps whatever model it had, and
       * a fix with no session takes the first of `heal.agents`.
       */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  quietHours: Schema.optionalKey(QuietHours),
  machine: Schema.optionalKey(Machine),
  jobs: Schema.optionalKey(SharedJobs),
  /**
   * Opt in to naming tracked repositories from your own list, over their
   * README titles. The watch job runs `command` each time and reads the JSON
   * array it prints, of objects with `github` (`owner/name`) and `name`, such
   * as `["dot", "repo", "list", "--json"]`. A name set by hand is kept. An
   * agent opened for a repository is named the same, and one from the
   * Attention or Releases page starts in the object's `path` when it has one.
   */
  names: Schema.optionalKey(
    Schema.Struct({
      command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    }),
  ),
  deps: Schema.optionalKey(
    Schema.Struct({
      /**
       * Upkeep's own rules, applied after the updater's, so they win. Each
       * matches and sets what an updater's rules do, such as `automerge`.
       */
      rules: Schema.optionalKey(Schema.Array(Rule)),
      /**
       * Repositories, as `owner/name`, whose updates Upkeep owns are applied,
       * checked and pushed to the default branch, one group at a time. None
       * by default, so the job only plans.
       */
      apply: Schema.optionalKey(Schema.Array(Schema.String)),
      /** Log what applying would push instead of pushing it; on by default. */
      dryRun: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  bump: Schema.optionalKey(
    Schema.Struct({
      /** By repository, as `owner/name`. */
      repos: Schema.optionalKey(Schema.Record(Schema.String, BumpRepo)),
    }),
  ),
  releases: Schema.optionalKey(
    Schema.Struct({
      /**
       * By repository, as `owner/name`. A repository tracked for the
       * unreleased job without one takes every default.
       */
      repos: Schema.optionalKey(Schema.Record(Schema.String, ReleaseRepo)),
    }),
  ),
  regression: Schema.optionalKey(
    Schema.Struct({
      /**
       * How likely, from 0 to 1, the decision model must think an update the
       * rules can't settle is to change how an app looks or behaves before
       * it's checked. At or above it the update is checked, below it isn't.
       * 0.3 by default, leaning towards a check, as a missed regression costs
       * more than a check. Without a model, or when it fails, it's checked.
       */
      threshold: Schema.optionalKey(
        Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
      ),
      /**
       * How many updates a day, across every worker, the decision model is
       * asked about, counted apart from `heal.decisionsPerDay`. Unlimited by
       * default, or 100 for the `opencode` provider; set it for a cloud
       * model on a shared or metered plan. Past it, an unclear update is
       * checked.
       */
      decisionsPerDay: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
    }),
  ),
  heal: Schema.optionalKey(
    Schema.Struct({
      decisions: Schema.optionalKey(DecisionModel),
      /** The agents a fix can go to; the first is the default. */
      agents: Schema.optionalKey(Schema.Array(Agent)),
      /** How long an agent has to fix a run, 30 minutes by default. */
      sessionMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /** The OpenCode command an agent runs in, `opencode2` by default. */
      opencode: Schema.optionalKey(Schema.String),
      /**
       * How many heals this worker runs at once, 3 by default. Two never work
       * on the same repository at the same time.
       */
      sessions: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      /**
       * How many heals a day, across every worker, the decision model is
       * asked about. Unlimited by default, or 300 for the `opencode`
       * provider; set it for a cloud model on a shared or metered plan.
       * Past it, heals are left for you.
       */
      decisionsPerDay: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      ),
      /** Upkeep's own repository, `timmo001/upkeep` by default. */
      repo: Schema.optionalKey(Schema.String),
      /**
       * A command the worker runs when a heal ends with a session that needs
       * you, such as a tool that parks a session for another machine. It
       * runs in the directory the agent worked in, with `{session}`,
       * `{directory}`, `{name}` (the name `names` gives the repository, or
       * its own) and `{title}` filled in. Its failing is logged, and the
       * heal still needs you.
       */
      handOff: Schema.optionalKey(
        Schema.Struct({
          command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
        }),
      ),
    }),
  ),
  /**
   * How many runs a lane takes at once on this worker, for the lanes whose
   * runs can go side by side: `quick` and `checks` 2 by default, and `survey`
   * 3. The server never runs the same job for the same repository twice at
   * once, so the extra ones take other jobs or repositories. Heals follow
   * `heal.sessions`, and the rest run one at a time.
   */
  lanes: Schema.optionalKey(
    Schema.Struct({
      quick: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      checks: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      survey: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  skills: Schema.optionalKey(
    Schema.Struct({
      /**
       * The OpenCode model and variant that changes skills for your
       * approval; the first of `heal.agents` by default.
       */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
      /** How long the agent has for a change, 30 minutes by default. */
      sessionMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /**
       * Other repositories whose skills the Skills page shows, beside the
       * shared skills repository: `repo` as `owner/name`, and `path`, the
       * folder in it that holds one folder per skill.
       */
      repos: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({ repo: Schema.String, path: Schema.String }),
        ),
      ),
    }),
  ),
  /**
   * The wiki this worker files entries into: a private repository, as
   * `owner/name`, kept here rather than in Upkeep so it stays private.
   */
  wiki: Schema.optionalKey(
    Schema.Struct({
      repo: Schema.String,
      /** The folder in it holding the wiki, `wiki` by default. */
      path: Schema.optionalKey(Schema.String),
      /**
       * The OpenCode model and variant that files entries; the first of
       * `heal.agents` by default.
       */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
      /** How long the agent has for a run, 20 minutes by default. */
      sessionMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /** How long the agent has to survey a repository, 45 minutes by default. */
      surveyMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
    }),
  ),
  /** How repositories are reviewed against the sources they follow. */
  sources: Schema.optionalKey(
    Schema.Struct({
      /**
       * The OpenCode model and variant that reviews a repository against its
       * changed sources; the first of `heal.agents` by default.
       */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
      /** How long the agent has for a repository, 30 minutes by default. */
      sessionMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /** How many source reviews start in a day, 8 by default. */
      dailyRuns: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  branches: Schema.optionalKey(
    Schema.Struct({
      /**
       * The OpenCode model and variant that rebases a branch behind the one
       * it follows; the first of `heal.agents` by default.
       */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
      /** How long the agent has for a branch, 30 minutes by default. */
      sessionMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
    }),
  ),
  /** Settings for running structured and agent reports. */
  reports: Schema.optionalKey(
    Schema.Struct({
      /** The OpenCode model and variant that writes agent reports and summaries. */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
      /** How long an agent report has to run, 20 minutes by default. */
      sessionMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
    }),
  ),
  /**
   * Draft comments for issues and pull requests in a devvm VM of their own,
   * for your approval in the Inbox. Only a worker with these claims assist
   * runs.
   */
  assist: Schema.optionalKey(
    Schema.Struct({
      /**
       * The agents a run can use, the first by default. `--agent` picks one
       * by its `name`, its `for` or its model, ignoring case.
       */
      agents: Schema.Array(Agent).check(Schema.isMinLength(1)),
      /** At most this many VMs at once, 4 by default. */
      vms: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      /** How long the agent has, 20 minutes by default. */
      minutes: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
      /**
       * How long the agent has when it's asked for screenshots or tests,
       * which build the pull request first, 45 minutes by default.
       */
      evidenceMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /**
       * devvm's network tier for the VM: `internet` by default, every public
       * host but never this machine or its network, so the agent can
       * research; `allowlist` for only GitHub, the package registries and
       * the hosts in `allow`.
       */
      network: Schema.optionalKey(Schema.Literals(["internet", "allowlist"])),
      /** Hosts the VM may reach beyond GitHub's and the package registries, on `allowlist`. */
      allow: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * devvm secrets the VM may use, saved on this machine with `devvm
       * secret set`, such as `github` for a read-only token that lifts
       * GitHub's rate limit. The VM only gets a placeholder: devvm's proxy
       * puts the value in on the secret's hosts.
       */
      secrets: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * devvm layers the VM gets, such as one with a browser for
       * screenshots, instead of the ones devvm's setup chose.
       */
      layers: Schema.optionalKey(Schema.Array(Schema.String)),
      /**
       * The folder the Inbox files the drafts' threads under, the folder
       * the worker runs in by default.
       */
      project: Schema.optionalKey(Schema.String),
      /** The devvm command, `devvm` by default. */
      devvm: Schema.optionalKey(Schema.String),
    }),
  ),
  /**
   * Check-ins on long turns: once a session on this machine's OpenCode service
   * has been working this long, a throwaway read-only agent reads its recent
   * messages and writes a line on how it's going, again at each interval
   * while the turn runs, and wakes its owner only when it looks stuck.
   */
  checkIns: Schema.optionalKey(
    Schema.Struct({
      /** How long a turn runs before its first check-in, 30 minutes by default. */
      afterMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /** How long between check-ins while it keeps running, 30 minutes by default. */
      everyMinutes: Schema.optionalKey(
        Schema.Number.check(Schema.isGreaterThan(0)),
      ),
      /**
       * The OpenCode model and variant the throwaway agent runs on, a small,
       * quick one: `github-copilot/claude-haiku-5.5` by default.
       */
      agent: Schema.optionalKey(
        Schema.Struct({
          model: Schema.String,
          variant: Schema.optionalKey(Schema.String),
        }),
      ),
      /** The read-only OpenCode agent it runs as, `plan` by default. */
      as: Schema.optionalKey(Schema.String),
      /** Turn check-ins off on this worker. */
      off: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

export type Settings = typeof Settings.Type;

const path = Config.String("UPKEEP_CONFIG").pipe(
  Config.orElse(() =>
    Config.String("XDG_CONFIG_HOME").pipe(
      Config.orElse(() =>
        Config.String("HOME").pipe(Config.map((home) => `${home}/.config`)),
      ),
      Config.map((root) => `${root}/upkeep/config.json`),
    ),
  ),
);

/** How a decision model is named to the server, `provider/model`. */
export const deciderName = (model: DecisionModel) =>
  `${model.provider}/${model.model}`;

/**
 * The OpenCode command these settings run decisions or agents in, or null
 * when they need none.
 */
export const openCodeCommand = (settings: Settings) =>
  settings.heal?.decisions?.provider === "opencode" ||
  (settings.heal?.agents ?? []).length > 0
    ? (settings.heal?.opencode ?? "opencode2")
    : null;

/** Minutes past midnight of an `HH:MM` time. */
const minutesOf = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);

  return hours * 60 + minutes;
};

/** Whether `at`, in milliseconds, falls in the quiet hours on the local clock. */
export const isQuiet = (hours: QuietHours, at: number) => {
  const local = DateTime.makeZonedUnsafe(at, {
    timeZone: DateTime.zoneMakeLocal(),
  });

  const now =
    DateTime.getPart(local, "hour") * 60 + DateTime.getPart(local, "minute");

  const start = minutesOf(hours.start);
  const end = minutesOf(hours.end);

  return start <= end ? now >= start && now < end : now >= start || now < end;
};

/** An agent as the server keeps it. */
export const agentModel = (agent: Agent): Domain.AgentModel => ({
  model: agent.model,
  variant: agent.variant ?? null,
});

/**
 * The agents in these settings, as the worker tells the server, with where
 * its Inbox is published.
 */
export const agentSetup = (
  settings: Settings,
  inbox: string | null,
): Domain.AgentSetup => ({
  inbox,
  decisions:
    settings.heal?.decisions === undefined
      ? null
      : deciderName(settings.heal.decisions),
  agents: (settings.heal?.agents ?? []).map((agent) => ({
    model: agent.model,
    variant: agent.variant ?? null,
    for: agent.for,
  })),
  launch: settings.attention?.launch !== undefined,
  resume: true,
  review: settings.attention?.review !== undefined,
  catchUp:
    settings.catchUp === undefined
      ? null
      : (settings.catchUp.schedule ?? "manual"),
});

/** Read the settings, or the defaults when there's no file. */
export const load = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* path;

  if (!(yield* fs.exists(file))) return {} satisfies Settings;

  return yield* fs
    .readFileString(file)
    .pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Settings)),
      ),
    );
});

/** Read the machine settings and `jobs` from the settings file. */
const loadJobs = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            machine: Schema.optionalKey(Machine),
            jobs: Schema.optionalKey(SharedJobs),
          }),
        ),
      ),
    ),
  );
});

/**
 * Read only the machine settings, failing when they or `jobs` are wrong, so a
 * typo stops the worker at start rather than leaving it to take every job.
 */
export const loadMachine = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* path;

  if (!(yield* fs.exists(file))) return undefined;

  const { machine } = yield* loadJobs(file);

  return machine;
});

/**
 * The settings that choose a worker's jobs, read once at start: its machine
 * settings and the shared jobs it takes.
 */
export interface JobChoice {
  readonly machine: Machine | undefined;
  readonly jobs: SharedJobs | undefined;
}

/** Read what chooses the worker's jobs, failing when it's wrong. */
export const loadJobChoice = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* path;

  if (!(yield* fs.exists(file)))
    return { machine: undefined, jobs: undefined } satisfies JobChoice;

  const { machine, jobs } = yield* loadJobs(file);

  return { machine, jobs } satisfies JobChoice;
});

/**
 * Whether a worker with these settings takes a job: a machine job when it
 * lists the job's stage, or doesn't list any and the stage isn't opt-in, and
 * any other job unless it only keeps its machine current or leaves the job
 * out of `jobs`.
 */
export const takes = (choice: JobChoice, job: Domain.Job | undefined) => {
  const { machine, jobs } = choice;

  if (job?.stage === undefined)
    return (
      machine?.only !== true &&
      (jobs === undefined || (job !== undefined && jobs.includes(job.id)))
    );

  if (machine?.stages === undefined) return job.optIn !== true;

  return machine.stages.some((stage) => stage === job.stage);
};

/** The machine stages and shared jobs a worker taking these jobs tells the server. */
export const machineReport = (
  choice: JobChoice,
  jobs: ReadonlyArray<string>,
): Domain.WorkerMachine => ({
  stages: jobs.flatMap((id) => {
    const stage = Catalogue.jobs.find((job) => job.id === id)?.stage;

    return stage === undefined ? [] : [stage];
  }),
  only: choice.machine?.only === true,
  ...(choice.machine?.schedules !== undefined && {
    schedules: choice.machine.schedules,
  }),
  ...(choice.jobs !== undefined && { jobs: choice.jobs }),
});
