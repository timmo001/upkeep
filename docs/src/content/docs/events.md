---
title: GitHub events
description: Let GitHub tell Upkeep about releases, pushes and workflow runs through a GitHub App, a Cloudflare Worker and a Cloudflare Queue.
---

Upkeep finds new work by polling on its schedules. GitHub can tell it
instead: a GitHub App sends every `release`, `push` and `workflow_run` from
your repositories, and what happens on pull requests for Shepherd, to a
Cloudflare Worker, which checks each delivery and adds
what Upkeep reads to a Cloudflare Queue. The server pulls from the queue
every few seconds, so nothing on it is opened to the internet, and events
wait out a restart: GitHub doesn't send a failed delivery again by itself,
but the queue keeps it for 24 hours.

Without the queue set up, the server runs on its schedules as it always has.
The schedules stay either way, as a slower catch-up for anything an event
misses: a delivery older than the queue's 24 hours, a push of more than three
tags, which GitHub sends no events for, or a tick lost to a restart.

## How it fits together

1. The **GitHub App** is installed on all your repositories, with read access
   to Contents and Actions, and a webhook for `release`, `push` and
   `workflow_run`. It needs no private key until it makes API calls itself.
2. The **events Worker** (`packages/events`) answers the webhook. It checks
   `X-Hub-Signature-256` against the webhook secret, rejecting everything
   when no secret is set, and queues only what Upkeep reads: the delivery ID,
   event, action, repository, ref, tag, the paths a push changed (up to 300),
   the workflow run's name, branch and conclusion, and the pull requests a
   pull request, review or check is on. Checks are only queued once they
   complete. A queue message is capped at 128 KB, and a push payload can be
   far bigger.
3. The **queue** has HTTP pull turned on.
4. The **server** pulls a batch, records each delivery by its ID so a repeat
   is dropped, then acknowledges the batch. A batch it can't record isn't
   acknowledged, so it comes back after a minute.

The server's log shows each new event and the runs it queued, and events are
kept for as long as runs are (`keep_days`).

## What each event starts

| Event                                                                                                            | What it does                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release` published, or promoted from a pre-release (`released`)                                                 | Records the release and queues `bump` if it's new, as the `releases` job does. The scheduled `releases` run then finds it recorded and queues nothing. A paused or parked `bump` holds it until it's let go.                |
| `push` to the default branch                                                                                     | Queues `watch` for the repository, and `sync` for it when it's tracked for sync. A push to groundwork queues `sync` for every app, and one to the skills repository queues `skill-consumers`.                               |
| `push` that changes the Renovate config or `tooling.yml`                                                         | Also queues `deps`, or `drift` and `sources`, for the repository. A push with more changed paths than the event carries (300) queues all three.                                                                             |
| `workflow_run` completed on the default branch                                                                   | Queues `ci` for the repository. A successful publish run in `arch-repo` (named `Publish <package>`) also queues `first-party` on each worker that runs it, so each machine upgrades its first-party packages straight away. |
| `pull_request`, `pull_request_review`, `pull_request_review_comment`, and `check_run` or `check_suite` completed | Only on [Shepherd](/running#shepherd)'s pull requests: one closed is let go, one opened joins its waiting branch, and anything else has the `shepherd` job read it in full, queued at once rather than within 5 minutes.    |

A run for one repository is only queued when the repository is tracked for
the job, or tracked at all for `watch`, and a waiting run for it or for every
repository is reused, so a burst of pushes queues one. Upkeep's own pushes
come back as events too: `watch` already knows their commits, and a `drift`
run that finds nothing to move ends as skipped.

Runs an event started show `event` as their trigger. `bump` starts seconds
after the release rather than up to 6 hours later, so it finds the
consumers straight away and starts each one as soon as the packages it needs
reach npm, checking every 15 seconds for up to 20 minutes. Consumers of the
release's workflow pins don't wait at all.

## Setting it up

1. Create the queue and turn on HTTP pull:

   ```bash
   cd packages/events
   bunx wrangler queues create upkeep-events
   bunx wrangler queues consumer http add upkeep-events
   ```

2. Deploy the Worker with `mise run events:deploy`, with the GitHub App's
   webhook secret in `WEBHOOK_SECRET` (step 4). It answers at
   `events.upkeep.timmo.dev`. The stack in `packages/events/alchemy.run.ts`
   holds the Worker and the queue, and the Deploy events workflow deploys it
   from `main` with the `WEBHOOK_SECRET` repository secret.
3. Create the GitHub App under your account: its webhook URL is the Worker's,
   with a long random webhook secret, such as from `openssl rand -hex 32`.
   Give it read access to Contents and Actions, subscribe it to Release, Push
   and Workflow run, and install it on all your repositories. For Shepherd,
   also give it read access to Pull requests and Checks, and subscribe it to
   Pull request, Pull request review, Pull request review comment, Check run
   and Check suite. Repositories without the App are read from your
   notifications instead.
4. Give the Worker and the Deploy events workflow the same secret. With it
   kept in 1Password, pipe it into the repository secret so it never shows on
   screen, then deploy the Worker again:

   ```bash
   op item get "Upkeep GitHub App webhook secret" --fields password --reveal \
     | tr -d '\n' | gh secret set WEBHOOK_SECRET
   ```

5. Create a Cloudflare API token limited to your account, with only Queues
   Write, then set the Home Assistant app's `events_account_id` (from
   `bunx wrangler whoami`), `events_queue_id` (from
   `bunx wrangler queues info upkeep-events`) and `events_token`, and restart
   it. Outside the app, they're `UPKEEP_EVENTS_ACCOUNT_ID`,
   `UPKEEP_EVENTS_QUEUE_ID` and `UPKEEP_EVENTS_TOKEN`. Keeping all three in
   one 1Password item makes them easy to set again. The app's log says
   "Pulling GitHub events from the Cloudflare Queue" once it's on.

The App's **Advanced** page lists each delivery and its response: `202` when
it was queued or isn't an event Upkeep takes, `204` for the ping, and `401`
when the secret doesn't match.

## Jobs as the App

The same App can run the jobs' own GitHub calls, so a day of bumps and syncs
counts against the App's rate limit rather than your account's, and their
pushes show as the App. The server holds the App's private key and hands each
worker an installation token, which it renews before the hour it lasts runs
out. The jobs that work across repositories on their own use it: bump,
labels, stalled updates, drift, sync, dependencies, CI, watch, skill
consumers, skill updates, releases and unreleased. Heals, changes, agents and
the jobs that read what involves you, such as attention, notifications and
the timeline, keep the worker's own `gh` login, as the App sees only your
public activity. So do
CI's reads and dismissals of your CI notifications, which belong to you, and
bump's search for the repositories that use a release, since GitHub's code
search returns only some of its matches to an installation token.

The App's rate limits are its own. While your login's are down to their
reserve, the jobs that run as the App still start, and while the App's are,
those jobs use your login instead, so work goes on with whichever has room.

1. Give the App read and write access to Contents, Pull requests, Issues,
   Workflows and Actions, and read access to Dependabot alerts, and approve
   the new permissions on its installation. Workflows is needed because bumps
   and drift edit `.github/workflows`, and Dependabot alerts because the
   dependencies job plans fixes for them.
2. Generate a private key on the App's page, keep it in 1Password, and delete
   the downloaded file.
3. Set the Home Assistant app's `github_app_id` and `github_app_key`, the key
   pasted as it is or in base64, and restart it. Outside the app, they're
   `UPKEEP_GITHUB_APP_ID` and `UPKEEP_GITHUB_APP_KEY`. Set
   `github_app_account` only when the App is installed on more than one
   account. The app's log says "Handing workers GitHub App tokens for the
   jobs' GitHub calls" once it's on.
4. Add the App as a bypass actor on any ruleset that stops direct pushes to
   the default branch, as it pushes there in place of your account.

A run of one of those jobs points `gh` at the token through `GH_TOKEN`, and
`git` at GitHub over HTTPS with a credential helper that gives the token, so
clones with an SSH remote push as the App too. Without the App set up, or
when the server can't make a token, every job uses the worker's login.
