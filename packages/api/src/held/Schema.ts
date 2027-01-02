/**
 * The held items' shapes: everything waiting on him, shown in the dashboard
 * as Decisions. The first answer stands, wherever it came from; a newer item
 * can supersede an older one; each can be sent to the Inbox, with a message
 * made without an agent.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  InboxThreadId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  Sha,
  WikiPath,
  WorkId,
} from "../ids.ts";
import { Ended, Role } from "../sessions/Schema.ts";

export const HeldKind = Schema.Literals([
  "decision",
  "permission",
  "review",
  "failure",
  "output",
  "wiki-change",
  "unowned-session",
  "asks-you",
  "landing",
]);

export type HeldKind = typeof HeldKind.Type;

export const Choice = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  detail: Schema.optionalKey(Schema.String),
});

export interface Choice extends Schema.Schema.Type<typeof Choice> {}

/** The scopes a permission's "Allow for" answer takes. */
export const PermissionScope = Schema.Literals([
  "these-repos",
  "all-repos",
  "globally",
]);

export type PermissionScope = typeof PermissionScope.Type;

/** The session that recorded an answer he gave in chat, or decided one itself, and the name it's shown by: its title, else its coordinator. */
export const Recorder = Schema.Struct({
  session: SessionId,
  name: Schema.NonEmptyString,
});

export interface Recorder extends Schema.Schema.Type<typeof Recorder> {}

/** A comment the user sends back: on a line of the text, or with `path`, on a side and line of the diff. */
export const PullNote = Schema.Struct({
  line: Schema.Int,
  text: Schema.String,
  path: Schema.optionalKey(Schema.String),
  side: Schema.optionalKey(Schema.Literals(["old", "new"])),
});

export interface PullNote extends Schema.Schema.Type<typeof PullNote> {}

/**
 * What an agent that answered a permission thinks of a lasting rule for it,
 * for the weekly audit: none, a fix to a rule that misreads a harmless
 * command, a tool the command should be pointed at, or letting agents do
 * something new.
 */
export const PermissionNote = Schema.Struct({
  verdict: Schema.Literals(["none", "fix-rule", "use-tool", "new-allow"]),
  /** The rule it would be. */
  rule: Schema.optionalKey(Schema.NonEmptyString),
  why: Schema.NonEmptyString,
});

export interface PermissionNote extends Schema.Schema.Type<
  typeof PermissionNote
> {}

export const Answer = Schema.Struct({
  choice: Schema.optionalKey(Schema.NonEmptyString),
  text: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(PermissionScope),
  /** `opencode` is a permission answered in OpenCode's terminal or app. */
  from: Schema.Literals(["dashboard", "inbox", "session", "cli", "opencode"]),
  at: Instant,
  /**
   * A permission's choice as it was picked, when `choice` is what OpenCode is
   * told, so a worker that doesn't know the pick still replies.
   */
  picked: Schema.optionalKey(Schema.NonEmptyString),
  note: Schema.optionalKey(PermissionNote),
  /** The standing answer that answered it. */
  standing: Schema.optionalKey(Schema.NonEmptyString),
  /** Set on a `session` answer: never shown as his own, always as recorded by this session. */
  recordedBy: Schema.optionalKey(Recorder),
  /** Set on an answer an agent decided itself: it's that agent's, never his, whatever `from` says. */
  decidedBy: Schema.optionalKey(Recorder),
  /** The boxes of a pull request's text the user ticked, by their lines. */
  ticked: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** What the pull request's card showed, `seenOf` it: an approval needs it and `ticked`. */
  seen: Schema.optionalKey(Schema.String),
  /** The user's comments on a pull request's text and diff, sent back with it. */
  notes: Schema.optionalKey(Schema.Array(PullNote)),
  /** The name of the dashboard's token the user answered with, such as a phone's. */
  device: Schema.optionalKey(Schema.String),
});

export interface Answer extends Schema.Schema.Type<typeof Answer> {}

/** The `standing` of a permission denied because no coordinator answered it in time: Upkeep's rule, never the user's answer. */
export const noAnswer = "no-answer";

/** The words every surface shows for an agent's answer, one a session recorded or one nobody gave, or nothing for any other. */
export const recordedLine = (answer: Answer | undefined) => {
  if (answer?.standing === noAnswer)
    return "Denied, as no coordinator answered in time";

  if (answer?.decidedBy !== undefined)
    return `Answered by the agent ${answer.decidedBy.name}`;

  if (answer?.from === "opencode") return "Answered in OpenCode";

  return answer?.from === "session"
    ? `Answered in chat, recorded by ${answer.recordedBy?.name ?? "an agent"}`
    : undefined;
};

/**
 * A permission card's lasting answers. OpenCode is told `allow-once` for each,
 * and the answer keeps the one picked.
 */
export const LastingChoice = Schema.Literals([
  "allow-folder",
  "allow-agent",
  "allow-until-done",
  "allow-project",
  "allow-exact",
  "allow-work",
  "allow-owner",
  "allow-everywhere",
]);

export type LastingChoice = typeof LastingChoice.Type;

export const isLasting = Schema.is(LastingChoice);

/**
 * The card's choice that covers the same tool until its script ends. It isn't
 * a lasting answer, and is the user's alone as one is.
 */
export const scriptChoice = "allow-script";

/** What an answer's `standing` starts with when a script's answer gave it. */
const scriptStanding = "script:";

export const scriptStandingOf = (held: string) => `${scriptStanding}${held}`;

/** Whether an answer was given by one for a script, not by a saved answer. */
export const isScriptStanding = (standing: string) =>
  standing.startsWith(scriptStanding);

/** What every surface says for a call a script's answer covered. */
export const coveredByScript = "Covered by your answer for that script";

/** What every answer for repositories shares, for a card to say once. */
export const lastingScope =
  "A lasting answer covers every machine, until you remove it in Settings.";

const everyMachine = new Set<string>([
  "allow-project",
  "allow-exact",
  "allow-work",
  "allow-owner",
  "allow-everywhere",
]);

/** Whether a card's choice is one `lastingScope` speaks of. */
export const coversEveryMachine = (choice: string) => everyMachine.has(choice);

/** OpenCode's three replies to a permission. */
export const PermissionReply = Schema.Literals(["once", "always", "reject"]);

export type PermissionReply = typeof PermissionReply.Type;

/** The reply OpenCode is sent for a card's choice. */
export const replyFor = (
  choice: string | undefined,
): PermissionReply | undefined => {
  if (choice === "allow-once") return "once";

  if (choice === "allow-always" || choice === "allow-for") return "always";

  if (choice === "deny") return "reject";

  return undefined;
};

/** Why a permission request went away without an answer. */
export const PermissionEnding = Schema.Literals([
  "session-ended",
  "stopped",
  "restarted",
  "reloaded",
  "unknown",
]);

export type PermissionEnding = typeof PermissionEnding.Type;

export const HeldState = Schema.Literals([
  "open",
  "answered",
  "superseded",
  "withdrawn",
]);

export type HeldState = typeof HeldState.Type;

/** What the item is about, for its links and the GitHub panel. */
export const About = Schema.Struct({
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  session: Schema.optionalKey(SessionId),
  repo: Schema.optionalKey(RepoSlug),
  number: Schema.optionalKey(Schema.Int),
  wiki: Schema.optionalKey(WikiPath),
  /**
   * A stable name for what a step's item is about, such as `skills:Skill
   * changes to land` or `ci:timmo001/upkeep`: a newer open item of the same
   * kind about the same subject supersedes the older one.
   */
  subject: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The subject of the standing Inbox thread the item goes to, such as
   * `timmo001/upkeep: security alerts`. Such an item goes to the Inbox
   * without being urgent.
   */
  thread: Schema.optionalKey(Schema.NonEmptyString),
});

export interface About extends Schema.Schema.Type<typeof About> {}

/** One commit of a review's change. */
export const ReviewCommit = Schema.Struct({
  sha: Schema.NonEmptyString,
  subject: Schema.String,
  /** The whole message as Git has it, which landing the patch keeps; without it `git am` reads it from the patch. */
  message: Schema.optionalKey(Schema.String),
});

export interface ReviewCommit extends Schema.Schema.Type<typeof ReviewCommit> {}

/**
 * What a rebase of a followed branch changed, for a review that shows only
 * that: the parent's commits it picked up, and how the replayed commits
 * compare with the ones they replace (`git range-diff`). A replayed commit
 * whose patch is as it was is only counted.
 */
export const ReviewRebase = Schema.Struct({
  /** The branch it follows. */
  parent: Schema.NonEmptyString,
  /** The parent's tip the branch sat on before the rebase, and the one it sits on now. */
  from: Schema.NonEmptyString,
  to: Schema.NonEmptyString,
  /** The parent's commits picked up, oldest first. */
  picked: Schema.Array(ReviewCommit),
  /** How many commits `picked` is of, when it keeps only the newest of many. */
  pickedCount: Schema.optionalKey(Schema.Int),
  /** How many of the branch's own commits were replayed. */
  replayed: Schema.Int,
  /** How many of those came out with the patch they had. */
  unchanged: Schema.Int,
  /** Replayed commits whose patch (or message) changed: the commit as it was and as it is. */
  changed: Schema.Array(
    Schema.Struct({ was: ReviewCommit, now: ReviewCommit }),
  ),
  /** Commits the rebase added, which the branch didn't have. */
  added: Schema.Array(ReviewCommit),
  /** Commits the rebase dropped that nothing explains (not upstream, not regenerated), which the review shows. */
  dropped: Schema.Array(ReviewCommit),
  /** How many dropped commits the parent already has with the same patch (by patch-id). */
  droppedUpstream: Schema.optionalKey(Schema.Int),
  /** How many dropped commits are the bot's regenerate commits, which are rebuilt. */
  droppedRegenerate: Schema.optionalKey(Schema.Int),
});

export interface ReviewRebase extends Schema.Schema.Type<typeof ReviewRebase> {}

/**
 * sem-jiff's semantic diff of one changed file it reads, for the review
 * sheet's Semantic view: both whole texts, the patch its operations sit on,
 * the operations and folds as the diff viewer draws them, and how many
 * operations change what the code does (`read`) and how many keep its
 * meaning (`skim`), such as a move, a rename or a reformat.
 */
export const SemanticFile = Schema.Struct({
  path: Schema.String,
  /** Where the file was before the change: the same as `path` unless it was renamed. */
  oldPath: Schema.String,
  oldText: Schema.String,
  newText: Schema.String,
  patch: Schema.String,
  operations: Schema.Array(Schema.Unknown),
  folds: Schema.Array(Schema.Unknown),
  read: Schema.Int,
  skim: Schema.Int,
});

export interface SemanticFile extends Schema.Schema.Type<typeof SemanticFile> {}

/**
 * The most files sem-jiff reads that a review can have semantic diffs for. A
 * change with more has none, so a sheet never draws some files semantically
 * and the rest plainly.
 */
export const maxSemanticFiles = 40;

/**
 * The most `semantic` text one review's detail keeps, as JSON: 4 MiB. The
 * whole old and new texts of its changed files are most of it, so a change of
 * a few dozen ordinary source files fits. Over it the review has none and
 * its sheet draws the plain line diff, so `held_details` (kept 30 days) can't
 * balloon.
 */
export const maxSemanticBytes = 4 * 1024 * 1024;

/** What a line note answers, in words Upkeep wrote: who raised it, a short quote of it and where. The quote is GitHub's text, so it's shown as text, never as markup. */
export const ReviewSource = Schema.Struct({
  /** Such as `wendevlin`, `Copilot` or `You`. */
  author: Schema.String,
  what: Schema.Literals([
    "comment",
    "review",
    "failed check",
    "conflict",
    "feedback",
  ]),
  quote: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
});

export interface ReviewSource extends Schema.Schema.Type<typeof ReviewSource> {}

/** How a note says who raised what it answers. */
export const sourceLead = (source: ReviewSource) => {
  switch (source.what) {
    case "comment":
      return `${source.author} commented`;
    case "review":
      return `${source.author} reviewed`;
    case "failed check":
      return "A check failed";
    case "conflict":
      return "It conflicted with its base branch";
    case "feedback":
      return "You sent it back";
  }
};

/** What the link to each kind of source is called. */
export const sourceLinkWords = {
  comment: "comment",
  review: "review",
  "failed check": "run",
  conflict: "pull request",
  feedback: "note",
} as const satisfies Record<ReviewSource["what"], string>;

/** A note on lines of one file of `diff`: `new` counts the file after the change, `old` before it. */
export const ReviewNote = Schema.Struct({
  lineStart: Schema.Int,
  lineEnd: Schema.Int,
  side: Schema.Literals(["new", "old"]),
  /** Why the lines changed, in plain text; empty when nobody said. */
  text: Schema.String,
  sources: Schema.Array(ReviewSource),
});

export interface ReviewNote extends Schema.Schema.Type<typeof ReviewNote> {}

/**
 * A change explained for its review: chapters over the files of `diff`, each
 * file once, with notes on the lines that answer what was asked. The Inbox's
 * guided review and the sheet both draw it. Everything but the notes is
 * markdown, with anyone else's words in it already made harmless.
 */
export const ReviewExplanation = Schema.Struct({
  title: Schema.NonEmptyString,
  intent: Schema.String,
  /** The checks run and what's left unchecked. */
  checks: Schema.String,
  /** The Inbox message the review is sent with, ending in what Approve does. */
  message: Schema.String,
  chapters: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      overview: Schema.String,
      files: Schema.Array(
        Schema.Struct({
          file: Schema.String,
          summary: Schema.String,
          notes: Schema.Array(ReviewNote),
        }),
      ),
    }),
  ),
});

export interface ReviewExplanation extends Schema.Schema.Type<
  typeof ReviewExplanation
> {}

/**
 * A blank an agent asks to have filled in a pull request's text, written there
 * as `{{upkeep:name}}`: the number of the pull request Upkeep opens from
 * `headRepo`:`branch` into `repo`, from a card of its own.
 */
export const PullBlankAsk = Schema.Struct({
  name: Schema.NonEmptyString,
  repo: RepoSlug,
  /** `repo` when left out. */
  headRepo: Schema.optionalKey(RepoSlug),
  branch: Schema.NonEmptyString,
});

export interface PullBlankAsk extends Schema.Schema.Type<typeof PullBlankAsk> {}

/** A blank on a card: what goes in, and once known or written, its number. */
export const PullBlank = Schema.Struct({
  name: Schema.String,
  repo: RepoSlug,
  headRepo: RepoSlug,
  branch: Schema.String,
  /** The pull request that goes in; left out while Upkeep hasn't opened it. */
  number: Schema.optionalKey(Schema.Int),
  /** `number` is written in the pull request on GitHub. */
  filled: Schema.optionalKey(Schema.Boolean),
});

export interface PullBlank extends Schema.Schema.Type<typeof PullBlank> {}

export const FilledBlank = Schema.Struct({
  name: Schema.String,
  number: Schema.Int,
});

/** An open pull request with blanks that can be written now, or never will be. */
export const PullFill = Schema.Struct({
  held: HeldId,
  repo: RepoSlug,
  number: Schema.Int,
  /** The text as it was last written, and as it reads with what's known now. */
  sent: Schema.String,
  text: Schema.String,
  filled: Schema.Array(FilledBlank),
  /** The blanks that stay empty, as their pull request was dropped. */
  dropped: Schema.Array(Schema.String),
  thread: Schema.optionalKey(Schema.String),
  coordinator: CoordinatorId,
});

export interface PullFill extends Schema.Schema.Type<typeof PullFill> {}

/** What a worker needs about blanks as it settles one card. */
export const PullFills = Schema.Struct({
  /** The card's own blanks, with each number known now. */
  blanks: Schema.Array(PullBlank),
  /** Open pull requests to write, its own and those that name it. */
  fills: Schema.Array(PullFill),
});

export interface PullFills extends Schema.Schema.Type<typeof PullFills> {}

/**
 * A pull request an agent hands in for the user to approve, before anything is
 * pushed: with `number`, an edit of that one's title, text or base; without
 * it, one to open, which needs `folder`, `base`, `branch`, `title` and the
 * text. Upkeep reads everything else itself, on the calling session's machine.
 */
export const PullAsk = Schema.Struct({
  repo: RepoSlug,
  number: Schema.optionalKey(Schema.Int),
  /** The base branch's name. */
  base: Schema.optionalKey(Schema.NonEmptyString),
  /** The repository the head branch is pushed to; `repo` when left out. */
  headRepo: Schema.optionalKey(RepoSlug),
  /** The head branch's name. */
  branch: Schema.optionalKey(Schema.NonEmptyString),
  /** The checkout with the commit, on the calling session's machine. */
  folder: Schema.optionalKey(Schema.NonEmptyString),
  /** The commit to push; the folder's HEAD when left out. */
  commit: Schema.optionalKey(Schema.NonEmptyString),
  title: Schema.optionalKey(Schema.NonEmptyString),
  body: Schema.optionalKey(Schema.String),
  /** A file with the text, read once, from `folder` when relative. */
  bodyFile: Schema.optionalKey(Schema.NonEmptyString),
  draft: Schema.optionalKey(Schema.Boolean),
  /** The line, from 1, of each empty box in the text that's the user's to tick: never its words, as two can read the same. */
  boxes: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** Hand it to Shepherd once it's open. */
  shepherd: Schema.optionalKey(Schema.Boolean),
  explained: Schema.optionalKey(ReviewExplanation),
  /** Blanks in the text that Upkeep fills with another pull request it opens: only when opening one. */
  blanks: Schema.optionalKey(Schema.Array(PullBlankAsk)),
  /** Not supported yet: a pull request with pictures goes by `gh.pr_create`. */
  attachments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

export interface PullAsk extends Schema.Schema.Type<typeof PullAsk> {}

/** A box in a pull request's text that's the user's to tick, by its line. */
export const PullBox = Schema.Struct({
  /** From 1, in the text split at line feeds. */
  line: Schema.Int,
  label: Schema.String,
});

export interface PullBox extends Schema.Schema.Type<typeof PullBox> {}

/**
 * What a pull request's title and text hold that a drawn page doesn't show,
 * each with its line: from 1 in the text, 0 for the title.
 */
export const PullHidden = Schema.Struct({
  /** Where an HTML comment opens. */
  comments: Schema.Array(Schema.Int),
  /** There are comments, and each is word for word one of the repository's own template. */
  template: Schema.Boolean,
  /** Invisible and direction-changing characters, as `U+202E`. */
  invisible: Schema.Array(
    Schema.Struct({ line: Schema.Int, char: Schema.String }),
  ),
  /** The people and teams it mentions, without the `@`. */
  mentions: Schema.Array(
    Schema.Struct({ line: Schema.Int, name: Schema.String }),
  ),
});

export interface PullHidden extends Schema.Schema.Type<typeof PullHidden> {}

/** A changed file's added and removed lines; neither for one whose contents the diff doesn't show. */
export const PullFile = Schema.Struct({
  path: Schema.String,
  added: Schema.optionalKey(Schema.Int),
  removed: Schema.optionalKey(Schema.Int),
});

export interface PullFile extends Schema.Schema.Type<typeof PullFile> {}

/** How far an approval got, each step when it was done: one that stopped halfway shows here. */
export const PullSteps = Schema.Struct({
  pushed: Schema.optionalKey(Instant),
  opened: Schema.optionalKey(Instant),
  /** The pull request, once opened or written. */
  url: Schema.optionalKey(Schema.String),
  shepherd: Schema.optionalKey(Instant),
  told: Schema.optionalKey(Instant),
});

export interface PullSteps extends Schema.Schema.Type<typeof PullSteps> {}

/** A pull request's title, text and base branch. */
export const PullText = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  base: Schema.String,
});

export interface PullText extends Schema.Schema.Type<typeof PullText> {}

/** How an approval ended: what was done in the user's name, or the card that asks again. */
export const PullOutcome = Schema.TaggedUnion({
  Done: {
    number: Schema.Int,
    url: Schema.String,
    at: Instant,
    /** What didn't go as the card said, such as Shepherd refusing it. */
    note: Schema.optionalKey(Schema.String),
  },
  Again: { held: HeldId, why: Schema.String },
});

export type PullOutcome = Schema.Schema.Type<typeof PullOutcome>;

/** A local file an agent's own call uploads with its pull request. */
export const PullAttachment = Schema.Struct({
  path: Schema.String,
  alt: Schema.optionalKey(Schema.String),
  sha256: Schema.String,
  size: Schema.Int,
});

export interface PullAttachment extends Schema.Schema.Type<
  typeof PullAttachment
> {}

const names = Schema.optionalKey(Schema.Array(Schema.String));

const uploads = {
  attachments: Schema.optionalKey(Schema.Array(PullAttachment)),
  uploadRepository: Schema.optionalKey(Schema.String),
};

const opening = {
  labels: names,
  assignees: names,
  reviewers: names,
  ...uploads,
};

const editing = {
  addLabels: names,
  removeLabels: names,
  addAssignees: names,
  removeAssignees: names,
  addReviewers: names,
  removeReviewers: names,
  ...uploads,
};

/** What an agent's own call sends beside the title, the text and the base. */
export const PullCall = Schema.Struct({ ...opening, ...editing });

export interface PullCall extends Schema.Schema.Type<typeof PullCall> {}

/**
 * `metadata.call` of a `gh.pr_create` or `gh.pr_edit` permission: everything
 * the call sends, fixed by effect-gh before it asks. One that doesn't decode
 * gets the plain permission card.
 */
export const PermissionCall = Schema.Union([
  Schema.Struct({
    v: Schema.Literal(1),
    tool: Schema.Literal("pr_create"),
    repo: RepoSlug,
    headRepo: RepoSlug,
    branch: Schema.NonEmptyString,
    /** The head branch's commit on GitHub, whole. */
    headSha: Sha,
    base: Schema.NonEmptyString,
    title: Schema.String,
    body: Schema.String,
    draft: Schema.Boolean,
    ...opening,
  }),
  Schema.Struct({
    v: Schema.Literal(1),
    tool: Schema.Literal("pr_edit"),
    repo: RepoSlug,
    number: Schema.Int,
    before: PullText,
    /** Only what the call changes. */
    title: Schema.optionalKey(Schema.String),
    body: Schema.optionalKey(Schema.String),
    base: Schema.optionalKey(Schema.NonEmptyString),
    ...editing,
  }),
]);

export type PermissionCall = typeof PermissionCall.Type;

/**
 * What Approve does to a pull request, all of it fixed when the card was made:
 * the card shows this and nothing else is sent. `title`, `body` and `base` are
 * what's written, the body with only the ticked boxes changed. One with `call`
 * is an agent's own `gh.pr_create` or `gh.pr_edit`, on its permission: Allow
 * lets the call send it.
 */
export const PullCard = Schema.Struct({
  repo: RepoSlug,
  /** The pull request an edit changes; left out to open one. */
  number: Schema.optionalKey(Schema.Int),
  headRepo: RepoSlug,
  branch: Schema.String,
  ...PullText.fields,
  /** An edit's text on GitHub when the card was made: it's written only while GitHub still has this. */
  before: Schema.optionalKey(PullText),
  draft: Schema.Boolean,
  boxes: Schema.Array(PullBox),
  shepherd: Schema.Boolean,
  /** The named blanks of `body` and what goes in each. */
  blanks: Schema.optionalKey(Schema.Array(PullBlank)),
  hidden: PullHidden,
  /** The commit to push. */
  commit: Schema.optionalKey(Schema.String),
  /** Where the head branch on GitHub was; left out when it wasn't there. */
  from: Schema.optionalKey(Schema.String),
  /** Where the change shown starts: the merge base of the base branch and `commit`. */
  mergeBase: Schema.optionalKey(Schema.String),
  /** Each changed file of the diff. */
  files: Schema.optionalKey(Schema.Array(PullFile)),
  /** What's on the head branch that `commit` doesn't have, when it isn't the card's to move. */
  others: Schema.optionalKey(
    Schema.Struct({
      commits: Schema.Array(ReviewCommit),
      diff: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Why it's asked again. */
  why: Schema.optionalKey(Schema.String),
  /** The card this one asks again for. */
  replaces: Schema.optionalKey(HeldId),
  /** The checkout the commit is pushed from, on the item's machine. */
  folder: Schema.optionalKey(Schema.String),
  steps: Schema.optionalKey(PullSteps),
  outcome: Schema.optionalKey(PullOutcome),
  call: Schema.optionalKey(PullCall),
  /** Why an agent's own call has no diff on its card. */
  noDiff: Schema.optionalKey(Schema.String),
});

export interface PullCard extends Schema.Schema.Type<typeof PullCard> {}

/** A pull request as the machine with its folder read it. */
export const PullGathered = Schema.Struct({
  card: PullCard,
  commits: Schema.Array(ReviewCommit),
  /** The change against the base, as GitHub will show it; empty for an edit. */
  diff: Schema.String,
});

export interface PullGathered extends Schema.Schema.Type<typeof PullGathered> {}

/** Why a pull request can't be handed in as it is. */
export class PullRefused extends Schema.TaggedError<PullRefused>()(
  "PullRefused",
  {
    message: Schema.String,
  },
) {}

/**
 * The worker says how far an approved pull request got (`step`), and how it
 * ended: `done`, or `again` with why, and what it reads now where that moved.
 */
export const SettlePull = Schema.Struct({
  held: HeldId,
  step: Schema.optionalKey(
    Schema.Literals(["pushed", "opened", "shepherd", "told"]),
  ),
  url: Schema.optionalKey(Schema.String),
  done: Schema.optionalKey(
    Schema.Struct({
      number: Schema.Int,
      url: Schema.String,
      note: Schema.optionalKey(Schema.String),
      /** The blanks written as it opened. */
      filled: Schema.optionalKey(Schema.Array(FilledBlank)),
    }),
  ),
  /** Blanks written into it since it opened. */
  filled: Schema.optionalKey(Schema.Array(FilledBlank)),
  again: Schema.optionalKey(
    Schema.Struct({
      why: Schema.String,
      gathered: Schema.optionalKey(PullGathered),
    }),
  ),
});

export interface SettlePull extends Schema.Schema.Type<typeof SettlePull> {}

/**
 * What a `review` item shows and lands: the change as `git format-patch`
 * output, and where it came from. It's stored apart from the item, so
 * `held.list` and `held.changes` stay small, and read with `held.detail`.
 */
export const ReviewDetail = Schema.Struct({
  repo: RepoSlug,
  /** The branch the change lands on. */
  branch: Schema.NonEmptyString,
  /** The commit the patch applies on top of. */
  base: Schema.NonEmptyString,
  commits: Schema.Array(ReviewCommit),
  /**
   * `git format-patch --stdout base..HEAD`. The server stores at most
   * `maxPatchBytes` of it: a file that would pass the cap, or a binary one,
   * is replaced by a one-line note and `partial` is set.
   */
  patch: Schema.String,
  /** The patch was cut to the cap, so landing uses the kept worktree. */
  partial: Schema.optionalKey(Schema.Boolean),
  /**
   * `git diff base HEAD`: the whole change as one unified diff, saved when the
   * item is held because the Inbox's door can't reach the worktree's machine.
   * It's what the Inbox's guided review shows, and absent when the change is
   * empty or over `maxPatchBytes`.
   */
  diff: Schema.optionalKey(Schema.String),
  /**
   * sem-jiff's semantic diff of each changed file it reads, saved when the
   * change is held, for the sheet's Semantic view. Absent when sem-jiff read
   * none of the files, the change is over `maxSemanticBytes`, or the worker
   * that held it doesn't make it: the sheet then draws the plain line diff.
   */
  semantic: Schema.optionalKey(Schema.Array(SemanticFile)),
  /**
   * The change explained, chapter by chapter with line notes on `diff`,
   * which the sheet then draws instead of `patch`. Absent for a change
   * nothing explains: the guide is one chapter and the sheet draws `patch`.
   */
  explained: Schema.optionalKey(ReviewExplanation),
  /**
   * Set when the change is a rebase of a followed branch that isn't clean:
   * `patch` and `diff` then hold only the range-diff of each commit it
   * changed, added or dropped (one file each, named by the commit), never the
   * branch's whole change, and `commits` is still every commit the kept
   * worktree holds, which Approve checks before it pushes.
   */
  rebase: Schema.optionalKey(ReviewRebase),
  /** Why the change is held for the user, in plain words: the first thing the card says. */
  heldBecause: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  agentSummary: Schema.optionalKey(Schema.String),
  /** Where the pull request's thread opens, added as the card is read. */
  threadUrl: Schema.optionalKey(Schema.String),
  reviewNotes: Schema.optionalKey(Schema.String),
  /** The kept worktree, on `machine`. */
  worktree: Schema.optionalKey(Schema.NonEmptyString),
  machine: Schema.optionalKey(MachineId),
  /**
   * The change can't land as a patch, as a rebase (it rewrites the branch) or
   * one holding a merge can't, so only the kept worktree's push can land it:
   * Approve is placed on `machine` and never applies the patch. False is known
   * to be neither, so any machine can land its patch while `machine` is off;
   * left out, nothing is known, and Approve is placed on `machine`.
   */
  rebased: Schema.optionalKey(Schema.Boolean),
  /** The builder's session, which Request changes may resume. */
  session: Schema.optionalKey(SessionId),
  /** What to run before landing; the repository's `mise run check` when absent. */
  validateCmd: Schema.optionalKey(Schema.NonEmptyString),
  /** Why the last Approve or Request changes didn't go through, for the sheet to say. */
  error: Schema.optionalKey(Schema.String),
  /**
   * Who settles the answer. Shepherd's own held fixes name it, so the
   * `review-settle` step leaves them to Shepherd's loop. `pull` comes with
   * `pull`, so a worker too old to know it can't read the item, rather than
   * land its diff as a patch.
   */
  handler: Schema.optionalKey(Schema.Literals(["shepherd", "pull"])),
  /** A pull request to open or edit on Approve, in place of landing a patch. */
  pull: Schema.optionalKey(PullCard),
});

export interface ReviewDetail extends Schema.Schema.Type<typeof ReviewDetail> {}

/** The most patch text `held_details` keeps for one item: 2 MiB. */
export const maxPatchBytes = 2 * 1024 * 1024;

/**
 * The choice ids of a `review` item that lands on Approve (release-17: 1b).
 * Request changes comes in two, so `AnswerHeld` needs no new field: the
 * note is its `text`, and the mode is the choice.
 */
export const reviewChoiceIds = [
  "approve",
  "revise-resume",
  "revise-fresh",
  "drop",
] as const;

export type ReviewChoiceId = (typeof reviewChoiceIds)[number];

/**
 * Who pulled an item back and why: a session of the item's coordinator, which
 * may only take it back, never answer it. Decisions, the Log and the Inbox say
 * "Pulled back by <coordinator>: <reason>".
 */
export const PulledBack = Schema.Struct({
  reason: Schema.NonEmptyString,
  session: SessionId,
});

export interface PulledBack extends Schema.Schema.Type<typeof PulledBack> {}

/** The words every surface shows for a pulled-back item. A wiki change an agent decided says only that. */
export const pulledBackLine = (item: {
  readonly kind: HeldKind;
  readonly coordinator: string;
  readonly pulledBack?: PulledBack;
}) => {
  if (item.pulledBack === undefined) return undefined;

  const { reason } = item.pulledBack;

  return item.kind === "wiki-change" &&
    /^(Approved|Rejected) by the agent /.test(reason)
    ? reason
    : `Pulled back by ${item.coordinator}: ${reason}`;
};

/** A script a command runs inline, shown on its own as well as in the command. */
export const PermissionScript = Schema.Struct({
  /** The fence language: "python", "js", "ts" or "bash". */
  language: Schema.NonEmptyString,
  code: Schema.String,
  /** What it is, such as "Python script (6 lines)". */
  label: Schema.NonEmptyString,
});

export interface PermissionScript extends Schema.Schema.Type<
  typeof PermissionScript
> {}

/** What the tool call names, which the server finds the piece of work by. Never shown. */
export const PermissionRefs = Schema.Struct({
  repo: Schema.optionalKey(Schema.String),
  branches: Schema.optionalKey(Schema.Array(Schema.String)),
  numbers: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** Inbox message ids the turn's own message names. */
  threads: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface PermissionRefs extends Schema.Schema.Type<
  typeof PermissionRefs
> {}

/** One part of a shell command that caused a permission prompt, as the guard reported it. */
export const AskedPart = Schema.Struct({
  part: Schema.NonEmptyString,
  /** The rule pattern that matched (`Rule:`), for the record and the coordinator. */
  rule: Schema.optionalKey(Schema.NonEmptyString),
  /** Why that part asked (`Reason:`), in plain words. */
  reason: Schema.optionalKey(Schema.NonEmptyString),
});

export interface AskedPart extends Schema.Schema.Type<typeof AskedPart> {}

/** Why a shell command asked for permission: the parsed parts, plus any plain text that didn't fit the two-line shape. */
export const AskedReason = Schema.Struct({
  parts: Schema.Array(AskedPart),
  text: Schema.optionalKey(Schema.NonEmptyString),
});

export interface AskedReason extends Schema.Schema.Type<typeof AskedReason> {}

/** Why a request is the user's alone: what its card says. */
export const TheirReason = Schema.Literals([
  "listed",
  "home-assistant",
  "machine",
  "stops",
  "comment",
  "pull-request",
  "unrecorded",
]);

export type TheirReason = typeof TheirReason.Type;

/**
 * What a permission prompt asks, as facts from OpenCode and Upkeep, with
 * secrets already hidden. The worker reads what the prompt and its session
 * say; the server adds names and the piece of work.
 */
export const PermissionContext = Schema.Struct({
  /** OpenCode's permission id, which ties the item to its prompt. Never shown. */
  id: Schema.NonEmptyString,
  /** One line of what will happen, with commands and paths in backticks. */
  sentence: Schema.NonEmptyString,
  /** A second line of facts from the call's own input, such as a title or a line count. */
  detail: Schema.optionalKey(Schema.String),
  /** The tool as OpenCode knows it, such as "shell", "edit" or "gh.pr_create". */
  tool: Schema.NonEmptyString,
  /** The whole command, diff or tool call, with its line breaks. */
  code: Schema.String,
  /** The fence language of `code`: "bash", "diff", "js" or "text". */
  language: Schema.NonEmptyString,
  scripts: Schema.optionalKey(Schema.Array(PermissionScript)),
  workdir: Schema.optionalKey(Schema.String),
  sessionTitle: Schema.NonEmptyString,
  /** The machine's name. */
  machine: Schema.NonEmptyString,
  /** The coordinator's name. */
  coordinator: Schema.optionalKey(Schema.String),
  repo: Schema.optionalKey(Schema.String),
  workTitle: Schema.optionalKey(Schema.String),
  workThread: Schema.optionalKey(InboxThreadId),
  /** Why the session was started. */
  why: Schema.optionalKey(Schema.String),
  /** The end of the agent's own last message. */
  said: Schema.optionalKey(Schema.String),
  /** The last steps the session finished, oldest first. */
  recent: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A secret in the command, script or text was hidden. */
  hidden: Schema.optionalKey(Schema.Boolean),
  /** Says how much was left out, when the code was over the cap. */
  truncated: Schema.optionalKey(Schema.String),
  /** Why no piece of work is named. */
  unsure: Schema.optionalKey(Schema.String),
  /** The agent that asked: its coordinator and session, which name its chat. */
  asker: Schema.optionalKey(
    Schema.Struct({ coordinator: CoordinatorId, session: SessionId }),
  ),
  /** Upkeep's own address, for links that open from another device. */
  upkeepUrl: Schema.optionalKey(Schema.String),
  /** The Inbox's full address, likewise. */
  inboxUrl: Schema.optionalKey(Schema.String),
  /** The nearest thread when the work has none: only linked, never posted in. */
  nearThread: Schema.optionalKey(
    Schema.Struct({ thread: InboxThreadId, title: Schema.String }),
  ),
  refs: Schema.optionalKey(PermissionRefs),
  /** The request as OpenCode asked it, with secrets hidden. */
  action: Schema.optionalKey(Schema.String),
  resources: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The patterns OpenCode's "always" would save. */
  save: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * `metadata.required`: it's on the user's list, so only the user answers.
   * The server sets it too where a request is theirs alone however it's asked,
   * or no record bears the card out.
   */
  required: Schema.optionalKey(Schema.Boolean),
  /**
   * Why it's the user's alone. The server sets it and drops any it's given; one
   * written before it has none.
   */
  reason: Schema.optionalKey(TheirReason),
  /**
   * Its detail carries the pull request the call sends, so it's answered only
   * on that card. The server sets it.
   */
  pull: Schema.optionalKey(Schema.Boolean),
  /**
   * The line a card says why in when it has no lasting answer, or no "Allow
   * for", for a request that isn't the user's alone. The server sets it and
   * drops any it's given.
   */
  noLasting: Schema.optionalKey(Schema.NonEmptyString),
  /** The GitHub repository of the session's folder, from its `origin`. */
  repository: Schema.optionalKey(RepoSlug),
  /** Which parts of a shell command asked for permission and why, parsed from the request's `message`. */
  askedBy: Schema.optionalKey(AskedReason),
});

export interface PermissionContext extends Schema.Schema.Type<
  typeof PermissionContext
> {}

/** A request as it's recorded: what was asked, by whom and where. */
export const PermissionFacts = Schema.Struct({
  /** OpenCode's `per_` id. */
  request: Schema.NonEmptyString,
  session: SessionId,
  /** Set on a subagent's request. */
  parent: Schema.optionalKey(SessionId),
  agent: Schema.optionalKey(Schema.String),
  directory: Schema.optionalKey(Schema.String),
  repository: Schema.optionalKey(RepoSlug),
  /** The tool call's id. */
  call: Schema.optionalKey(Schema.String),
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  save: Schema.optionalKey(Schema.Array(Schema.String)),
  required: Schema.optionalKey(Schema.Boolean),
  /** Which parts of a shell command asked for permission and why, parsed from the request's `message`. */
  askedBy: Schema.optionalKey(AskedReason),
});

/**
 * A permission request a worker saw OpenCode ask, in any session on its
 * machine. `command`, `input` and `workdir` are unmasked: the server compares
 * and hashes them and writes none of them down.
 */
export const AskedPermission = Schema.Struct({
  ...PermissionFacts.fields,
  /** A shell command's whole text. */
  command: Schema.optionalKey(Schema.String),
  /** A tool call's whole input; unset when it can't be told which call asked. */
  input: Schema.optionalKey(Schema.Json),
  /** Where the command or call acts: its own folder, else the session's. */
  workdir: Schema.optionalKey(Schema.String),
  /** The top of the checkout the directory is in; unset outside one. */
  root: Schema.optionalKey(Schema.String),
  /**
   * The one repository a push from `workdir` to `origin` can go to; unset when
   * Git's config can send it elsewhere, or says what's pushed.
   */
  pushRepository: Schema.optionalKey(RepoSlug),
  /**
   * The tool as a script writes it, such as `gh.pr_close`: set only when the
   * script in `call` is still running, the call that asked is certain and
   * `input` is all of it.
   */
  scriptTool: Schema.optionalKey(Schema.NonEmptyString),
});

export interface AskedPermission extends Schema.Schema.Type<
  typeof AskedPermission
> {}

/** What the server has to say of a request it was told of. */
export const AskedOutcome = Schema.Struct({
  /** The standing answer that covers it: the worker allows it once. */
  standing: Schema.optionalKey(Schema.NonEmptyString),
});

export interface AskedOutcome extends Schema.Schema.Type<typeof AskedOutcome> {}

/** A request with what the server adds: the machine that saw it, and whose session asked. */
export const RecordedPermission = Schema.Struct({
  ...AskedPermission.fields,
  machine: MachineId,
  role: Schema.optionalKey(Role),
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  /** The repositories of the session's work. */
  workRepos: Schema.optionalKey(Schema.Array(RepoSlug)),
  /** `workdir` is in a repository Upkeep tracks, which only the server writes. */
  tracked: Schema.optionalKey(Schema.Boolean),
  /** `workdir` pushes to the user's own repository, no fork; server's alone. */
  originOwn: Schema.optionalKey(Schema.Boolean),
  /** The repository `gh.run_cancel` acts on is the user's own; server's alone. */
  repoOwn: Schema.optionalKey(Schema.Boolean),
  /** Why it was judged the user's alone, which only the server writes. */
  reason: Schema.optionalKey(TheirReason),
});

export interface RecordedPermission extends Schema.Schema.Type<
  typeof RecordedPermission
> {}

/** How OpenCode's request ended, as the worker saw it: its reply, else why it went. */
export const SettledPermission = Schema.Struct({
  request: Schema.NonEmptyString,
  session: SessionId,
  reply: Schema.optionalKey(PermissionReply),
  endedBy: Schema.optionalKey(PermissionEnding),
  /** Who ended its session and why, filled in by the server from the session. */
  sessionEnded: Schema.optionalKey(Ended),
});

export interface SettledPermission extends Schema.Schema.Type<
  typeof SettledPermission
> {}

/**
 * One event of a permission request, in the format the machines' own logs
 * use, so an audit reads both and matches them by `request`. Unknown values
 * are left out.
 */
export const PermissionRecord = Schema.Struct({
  at: Instant,
  machine: MachineId,
  harness: Schema.Literal("opencode"),
  event: Schema.Literals(["asked", "answered", "ended"]),
  ...PermissionFacts.fields,
  role: Schema.optionalKey(Role),
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  /** The card it got; none for a subagent's or a session Upkeep doesn't own. */
  held: Schema.optionalKey(HeldId),
  /** What it counts as: `action` plus what it would save, else the program. */
  kind: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(PermissionReply),
  scope: Schema.optionalKey(PermissionScope),
  /** `coordinator` is any agent. */
  answeredBy: Schema.optionalKey(
    Schema.Literals(["user", "coordinator", "rule", "unknown"]),
  ),
  /** The session that answered. */
  answeredIn: Schema.optionalKey(SessionId),
  via: Schema.optionalKey(Schema.Literals(["upkeep", "opencode", "unknown"])),
  endedBy: Schema.optionalKey(PermissionEnding),
  /** For one that ended with its session: who ended that and why. */
  sessionEnded: Schema.optionalKey(Ended),
  note: Schema.optionalKey(PermissionNote),
  standing: Schema.optionalKey(Schema.NonEmptyString),
});

export interface PermissionRecord extends Schema.Schema.Type<
  typeof PermissionRecord
> {}

/** How long permission records are kept. */
export const permissionRecordDays = 90;

export const PermissionRecordFilter = Schema.Struct({
  /** Only requests asked from then on. */
  since: Schema.optionalKey(Instant),
  /** Only requests that haven't ended. */
  open: Schema.optionalKey(Schema.Boolean),
  machine: Schema.optionalKey(MachineId),
});

export interface PermissionRecordFilter extends Schema.Schema.Type<
  typeof PermissionRecordFilter
> {}

/** A coordinator passes a permission it has on to the user, saying why. */
export const EscalateHeld = Schema.Struct({
  held: HeldId,
  reason: Schema.NonEmptyString,
  session: Schema.optionalKey(SessionId),
});

export interface EscalateHeld extends Schema.Schema.Type<typeof EscalateHeld> {}

/** A lasting answer to permissions, which Upkeep keeps itself for every machine. */
export const StandingAnswer = Schema.Struct({
  id: Schema.NonEmptyString,
  /** `kind` covers its `kinds`; `exact` one command or tool call. */
  match: Schema.Literals(["kind", "exact"]),
  /** The action of the request it was made from. */
  action: Schema.String,
  /** What a `kind` answer covers, with `@` for a repository a call names. */
  kinds: Schema.Array(Schema.String),
  /** An `exact` answer's command or call, secrets hidden. */
  shown: Schema.optionalKey(Schema.String),
  resources: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Where an `exact` answer's command runs, `.` for the checkout's folder. */
  folder: Schema.optionalKey(Schema.String),
  reach: Schema.Literals(["repos", "owner", "everywhere"]),
  /**
   * Set on an answer for one folder, which only that machine's requests from
   * there get. Its `reach` is `repos` with none, as older dashboards know no
   * other.
   */
  machine: Schema.optionalKey(MachineId),
  /**
   * Set on an answer that ends with its agent, or with its work: what it
   * covers, and what ending takes it away. `reach` is `repos` with none.
   */
  session: Schema.optionalKey(SessionId),
  work: Schema.optionalKey(WorkId),
  /** For `repos`. */
  repos: Schema.optionalKey(Schema.Array(RepoSlug)),
  /** For `owner`. */
  owner: Schema.optionalKey(Schema.NonEmptyString),
  /** The words of the choice that made it. */
  label: Schema.NonEmptyString,
  /** What the label leaves out, in the card's words. */
  detail: Schema.optionalKey(Schema.NonEmptyString),
  from: Schema.Literals(["dashboard", "inbox"]),
  at: Instant,
  /** When it last let a request through. */
  used: Schema.optionalKey(Instant),
  /** The card whose answer made it. */
  held: Schema.optionalKey(HeldId),
});

export interface StandingAnswer extends Schema.Schema.Type<
  typeof StandingAnswer
> {}

export const StandingAnswerRef = Schema.Struct({
  standing: Schema.NonEmptyString,
});

export interface StandingAnswerRef extends Schema.Schema.Type<
  typeof StandingAnswerRef
> {}

export const Held = Schema.Struct({
  id: HeldId,
  kind: HeldKind,
  coordinator: CoordinatorId,
  title: Schema.NonEmptyString,
  /** The data summary: "held because this job's failing, needs your say". */
  summary: Schema.String,
  /** A permission's prompt in full; absent on one an older worker held. */
  permission: Schema.optionalKey(PermissionContext),
  /** Every decision comes with one. */
  recommendation: Schema.optionalKey(Schema.NonEmptyString),
  choices: Schema.Array(Choice),
  about: About,
  /** Urgent things that break others may reach the Inbox on their own. */
  urgent: Schema.Boolean,
  /** Personal or work, for the dashboard's split; default follows work time. */
  area: Schema.Literals(["personal", "work"]),
  state: HeldState,
  answer: Schema.optionalKey(Answer),
  supersededBy: Schema.optionalKey(HeldId),
  sent: Schema.optionalKey(
    Schema.Struct({ thread: InboxThreadId, message: InboxMessageId }),
  ),
  createdAt: Instant,
  /** When it stopped being open: answered, superseded or withdrawn. */
  settledAt: Schema.optionalKey(Instant),
  /** An agent pulled it back, saying why, from this session; never his answer. */
  pulledBack: Schema.optionalKey(PulledBack),
  /**
   * A permission a coordinator has before the user: who, and when it goes to
   * the user anyway. Absent once the user has it.
   */
  withCoordinator: Schema.optionalKey(
    Schema.Struct({ coordinator: CoordinatorId, until: Instant }),
  ),
  /** Why a permission a coordinator had came to the user; `by` when an agent passed it on. */
  passedOn: Schema.optionalKey(
    Schema.Struct({
      reason: Schema.NonEmptyString,
      at: Instant,
      by: Schema.optionalKey(Recorder),
    }),
  ),
});

export interface Held extends Schema.Schema.Type<typeof Held> {}

export const NewHeld = Schema.Struct({
  /** Repeating a key returns the item already held for it. */
  key: Schema.optionalKey(Schema.NonEmptyString),
  kind: HeldKind,
  coordinator: CoordinatorId,
  title: Schema.NonEmptyString,
  summary: Schema.String,
  recommendation: Schema.optionalKey(Schema.NonEmptyString),
  choices: Schema.Array(Choice),
  about: About,
  urgent: Schema.optionalKey(Schema.Boolean),
  /** Defaults to `work` for the `home-assistant` coordinator, `personal` for every other. */
  area: Schema.optionalKey(Schema.Literals(["personal", "work"])),
  /** Older items this one replaces. */
  supersedes: Schema.optionalKey(Schema.Array(HeldId)),
  /** Only for imported items, which keep their original time and write nothing to the Log. */
  at: Schema.optionalKey(Instant),
  /** For a `review` item: the change it shows and lands (release-17: 1a). */
  detail: Schema.optionalKey(ReviewDetail),
  /** For a `permission` item: what the prompt asks. */
  permission: Schema.optionalKey(PermissionContext),
  /**
   * For a `review` item: a pull request to open or edit on Approve. The server
   * writes the item's title, summary, choices and `detail` from it.
   */
  pull: Schema.optionalKey(PullAsk),
  /** The session a `pull` is handed in from, which the plugin and the CLI stamp. */
  session: Schema.optionalKey(SessionId),
});

export interface NewHeld extends Schema.Schema.Type<typeof NewHeld> {}

export const HeldRef = Schema.Struct({ held: HeldId });

export interface HeldRef extends Schema.Schema.Type<typeof HeldRef> {}

/**
 * Takes an open item back. `him` is the dashboard's Dismiss, which the Log
 * words as his; `system` (the default) is a step or service withdrawing what
 * no longer applies (release-17: 3g). The server sets `by` from the caller's
 * token, whatever it says. An agent pulls an item back only with a `reason`
 * and the `session` it calls from, which the plugin and the CLI stamp.
 */
export const WithdrawHeld = Schema.Struct({
  held: HeldId,
  by: Schema.optionalKey(Schema.Literals(["him", "system"])),
  reason: Schema.optionalKey(Schema.NonEmptyString),
  session: Schema.optionalKey(SessionId),
});

export interface WithdrawHeld extends Schema.Schema.Type<typeof WithdrawHeld> {}

export const HeldFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  kinds: Schema.optionalKey(Schema.Array(HeldKind)),
  states: Schema.optionalKey(Schema.Array(HeldState)),
  area: Schema.optionalKey(Schema.Literals(["personal", "work", "all"])),
});

export interface HeldFilter extends Schema.Schema.Type<typeof HeldFilter> {}

export const AnswerHeld = Schema.Struct({
  held: HeldId,
  choice: Schema.optionalKey(Schema.NonEmptyString),
  text: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(PermissionScope),
  note: Schema.optionalKey(PermissionNote),
  from: Answer.fields.from,
  /** The session an agent's answer comes from, which the plugin and the CLI stamp. */
  session: Schema.optionalKey(SessionId),
  /** Set by the server from `session`, whatever the caller says. */
  recordedBy: Schema.optionalKey(Recorder),
  /** Set by the server from `session`, whatever the caller says. */
  decidedBy: Schema.optionalKey(Recorder),
  ticked: Answer.fields.ticked,
  seen: Answer.fields.seen,
  notes: Answer.fields.notes,
  /** Set by the server from the caller's token, whatever the caller says. */
  device: Answer.fields.device,
});

export interface AnswerHeld extends Schema.Schema.Type<typeof AnswerHeld> {}

/** The Inbox message for an item, made without an agent. */
export const InboxPayload = Schema.Struct({
  held: HeldId,
  subject: Schema.NonEmptyString,
  body: Schema.String,
  thread: Schema.optionalKey(InboxThreadId),
});

export interface InboxPayload extends Schema.Schema.Type<typeof InboxPayload> {}

export const MarkSent = Schema.Struct({
  held: HeldId,
  thread: InboxThreadId,
  message: InboxMessageId,
  /** The card was asked again: record the new message over the old. */
  replace: Schema.optionalKey(Schema.Boolean),
});

export interface MarkSent extends Schema.Schema.Type<typeof MarkSent> {}

export class HeldNotFound extends Schema.TaggedError<HeldNotFound>()(
  "HeldNotFound",
  {
    held: HeldId,
  },
) {}

/** The first answer stands; a later one gets this, with the answer that stood. */
export class AlreadyAnswered extends Schema.TaggedError<AlreadyAnswered>()(
  "AlreadyAnswered",
  {
    held: HeldId,
    answer: Answer,
  },
) {}

/** An answer to an item that was superseded or withdrawn. */
export class HeldClosed extends Schema.TaggedError<HeldClosed>()("HeldClosed", {
  held: HeldId,
  state: HeldState,
}) {}

export class InvalidAnswer extends Schema.TaggedError<InvalidAnswer>()(
  "InvalidAnswer",
  {
    held: HeldId,
    message: Schema.String,
  },
) {}

/** The database refused a call. An error the caller gets, where a defect would drop its connection with every other call on it. */
export class StoreFailed extends Schema.TaggedError<StoreFailed>()(
  "StoreFailed",
  {
    message: Schema.String,
  },
) {}
