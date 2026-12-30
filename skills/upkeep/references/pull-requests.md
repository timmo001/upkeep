# Pull requests

`upkeep_held_hold` with `pull` hands Upkeep a pull request to open, or an edit of
one's title, text or base. On the user's Approve, Upkeep pushes that commit,
opens or edits the pull request and tells your session the number. So hand it in
before you push.

## Hand it in

Commit first: a folder with uncommitted changes, untracked files included, is
refused, so keep a text file outside it.

```js
await tools.upkeep_held_hold({
  kind: "review",
  coordinator: "<your coordinator>",
  title: "<title>",
  summary: "",
  choices: [],
  about: { thread: "<the work's Inbox thread name>", work: "<work id>" },
  pull: {
    repo: "owner/name",
    base: "main",
    branch: "<head branch>",
    folder: "/path/to/worktree",
    title: "<title>",
    bodyFile: "/tmp/opencode/<task>/body.md",
    draft: false,
    boxes: [12],
    shepherd: false,
    explained: { title, intent, checks, message, chapters },
  },
});
```

- Upkeep writes the card's title, summary and choices itself. Without
  `about.thread`, nothing tells the user in the Inbox that it's waiting.
- `headRepo` is the fork holding the branch, when it isn't `repo`. `commit` is
  the folder's `HEAD` unless given. Give `body` or `bodyFile`.
- `boxes` lists the line, from 1, of each empty box in the text that's the
  user's to tick. Never tick one for them. Tick the others only where true.
- `shepherd` is true only where the user wants Shepherd to have it.
- `explained` is your explanation of the change, as a guided review has.
- An edit takes `repo`, `number` and what changes of `title`, `body` or
  `bodyFile`, and `base`. New commits on an open pull request are an ordinary
  push.
- Leave `key` out: handing the same one in again replaces the card still open.

## One approval

The card is the only ask, and only the user's answer from it counts. Send no
question or guided review for the same change, and no Inbox message about the
card: Upkeep posts its own in `about.thread`.

## Two that link to each other

Write `{{upkeep:name}}` in the text where the other's `owner/repo#number` goes,
and name that pull request in
`blanks: [{ name, repo, headRepo, branch }]`. Upkeep fills it once it has opened
that one from an approved card. Blanks only go in a new pull request's text.

## After the card

- **Sent back:** the comments arrive in your session. Make the changes, commit
  and hand in a new one.
- **Asked again**, because something moved since the card was made: the new card
  says what changed, and there's nothing to hand in.
- **Dropped:** nothing was pushed or changed.

## When to use `gh` instead

When Upkeep is down, there are pictures or attachments, or it refuses for a
reason you can't fix, use `gh.pr_create` or `gh.pr_edit`, which ask. The user's
boxes stay empty there too, and you name them. Upkeep's own runs can't hand one
in. Comments, replies, reviews, merging and closing don't go this way.
