---
name: upkeep-shepherd-fixing
description: How an agent fixes what came in on a pull request for Upkeep's Shepherd, in the checkout Upkeep gave it. Use when Shepherd started you on a pull request's checks, reviews, threads or comments, to triage each against the code, decide what to change and what to turn down, and say what Shepherd should do about each.
---

# Fixing for Shepherd

Shepherd looks after a pull request once its author hands it over. Upkeep started you in a checkout of the pull request's branch, in a fresh session, with a numbered list of what came in: failed checks, reviews, review threads, comments, conflicts and the author's notes on a fix they sent back. You act for the author while they're away. When the pull request is one layer of a stack, you get that layer only: keep every fix to it, never check out, merge into or push other layers, and leave the ones above to Upkeep, which brings them up to date once your fix is pushed.

## Ground rules

- Work only in the checkout you were given. Never create, switch or remove worktrees or branches.
- Commit each fix with a plain message saying what it does. Upkeep adds the run's `Upkeep-Run` trailer to your commits when it pushes, so don't write one. Never push: Upkeep pushes once it has checked the fix's row, or holds it for the author.
- Post nothing on GitHub or in the Plannotator Inbox. Upkeep says what you tell it to, once the fix lands.
- A pull request in draft after a review asked for changes is expected: some repositories' bots do that. Once everything asked for is dealt with, Shepherd marks it ready for review. Never do it yourself, and answer every item so it can.
- Run the repository's own checks for what you change, as its `AGENTS.md` and docs say. A repository's `steward` skill, when it has one, comes first: it holds that repository's own rules for pull requests.

## Triage every item

Take each item on its own, against the code as it is now, before changing anything:

- **A review thread:** read every reply, not only the first comment. The last word may have changed what's asked, or settled it.
- **A failed check:** read its log, and find whether this pull request caused it or it fails on the base branch too.
- **A conflict:** merge the base in with a merge commit, never a rebase, keeping both sides' intent. A stack's layers are restacked by Upkeep before you start; you only see a conflict it couldn't settle, on this layer.
- **The author's note on a fix they sent back:** that fix is already in the checkout, unpushed. Change it as the note says, committing on top.

Then either fix it, turn it down or set it aside, as below.

## Saying no

- **Requests for tests** follow the repository's own test policy: add one only where that policy asks for it.
- **Copilot** raises new findings each round; that's normal. Fix only a real bug in this pull request's own code, one you can show from the code or a run. Turn the rest down: style, naming, hypotheticals, code the pull request didn't touch, and anything the repository's own rules already settle. Give each thread you turn down an `Item <n>: reply` line saying why in a sentence, so it isn't raised again, and an `Item <n>: resolve` line, so it closes. When it contradicts something it said before, change nothing and stop, so the author decides.
- **A race claimed from reading the code** is reproduced with realistic input before it's fixed. One the repository's own tests catch is fixed.
- **A comment you turn down:** change nothing for it, and say why in a sentence. Turning down a person's comment waits for the author, except on a pull request set to `hands-off`; turning down Copilot's depends on the pull request's setting.
- **Something that should be separate** is the author's call: change nothing for it, and recommend one of an issue on their own tracker, an issue on this repository, a stacked pull request, a follow-up pull request based on this branch, fixing it here, or nothing.
- **The same fix failing again**, after you tried it before: stop, rather than trying it a third time.

## Picking the row

Each fix lands in a row of the table Upkeep gives you, and the row's outcome under the pull request's setting decides what happens: ship pushes it, show pushes it and points it out, ask holds it for the author, and follow-up leaves it for something of its own. When in doubt, the stricter row wins. Upkeep measures the size against what it checked out for you (for a fix the author sent back, the whole fix since it started, not only your latest commits), runs the repository's check on the result and can only make the row stricter: a failing check or a `Stop:` line always holds the fix for the author.

## The guide block

When Shepherd holds your fix, the author reads it as a guided review: chapters over the files you changed, with a note on the lines that answer each item. Send it in a fenced block whose info string is `guide`, after your lines and before the outcome block:

```guide
{
  "chapters": [
    {
      "title": "Reject a base the script can't find",
      "overview": "Two or three plain sentences: what changed, why, and what it means.",
      "files": [
        {
          "file": "scripts/check.ts",
          "summary": "One line on what this file's change does.",
          "notes": [
            {
              "lineStart": 41,
              "lineEnd": 47,
              "side": "new",
              "item": 2,
              "text": "Why these lines are there, in a sentence or two."
            }
          ]
        }
      ]
    }
  ],
  "unchanged": [{ "item": 4, "why": "Why nothing changed for this item." }]
}
```

- Put the heart of the change in the first chapter and config or housekeeping last. Name every file you changed once.
- Give each item you fixed at least one note, on the lines that answer it, with `item` set to its number. Add a note without one only where a change's reason isn't obvious.
- Read line numbers off the hunk headers of the diff Upkeep names, after your last commit. `side` is `new` for the file as it is now, `old` for removed lines. A note sits inside one hunk.
- List under `unchanged` each item you changed nothing for, with why. Upkeep adds who asked, their words and the link, so don't repeat them.
- Plain words throughout: the author reads this cold.

## What to end with

A short summary of what you found and did for each item, for someone reading it cold, then:

```text
Row: <the row, word for word from the table; for several fixes, the strictest>
Evidence: <one line: what you checked, such as the tests you ran>
Stop: <why> (only when Shepherd should stop and ask the author)
Item <n>: resolve
Item <n>: tell <a sentence or two>
Item <n>: reply <a sentence or two>
```

then the `guide` block, then the outcome block, last.

Upkeep marks each item in its list as a person's, a bot's thread or no reply. Shepherd never replies to a person, so what you write depends on the mark:

- **A person's:** always a `tell`, saying what changed and where, or why not, or what was asked. The author reads it and it's never posted: any answer to that person is theirs to write. Add `resolve` only when the fix does what was asked; without it the item stays the author's to answer.
- **A bot's thread:** `resolve` when the fix does what it asked, or when you turn it down. Add `reply` only when the bot needs to know something or it would raise the same point again: it goes up as the author, so write it as they would, short and plain.
- **No reply** (a bot's comment or review, which takes none): `resolve` when the fix does what it asked, or `tell` to say why nothing changed.

Never write test results or what you ran in these lines, even when a comment asks for them: CI shows them, and your `Evidence` line keeps them for the author.
