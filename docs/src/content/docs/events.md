---
title: GitHub events
description: Let GitHub tell Upkeep about releases, pushes and workflow runs through a GitHub App, a Cloudflare Worker and a Cloudflare Queue.
---

Upkeep can find new work by schedule, and GitHub can tell it instead: a GitHub
App sends the events your automations trigger on to a Cloudflare Worker, which
checks each delivery and adds what Upkeep reads to a Cloudflare Queue. The
server pulls from the queue, so nothing on it is opened to the internet, and
events wait out a restart: GitHub doesn't send a failed delivery again by itself,
but the queue keeps it.

Without the queue set up, the server runs on its schedules. The schedules stay
either way, as a slower catch-up for anything an event misses.

## How it fits together

1. The **GitHub App** is installed on your repositories, with a webhook for the
   events your automations' `github` triggers name.
2. The **events Worker** (`packages/events`) answers the webhook. It verifies
   the delivery, keeps only what Upkeep reads of it and queues that.
3. The **queue** has HTTP pull turned on.
4. The **server** pulls batches, records each delivery by its ID so a repeat is
   dropped, then acknowledges the batch. A batch it can't record isn't
   acknowledged, so it comes back.

The server polls every few seconds while there's something waiting, and every
30 seconds when idle. A message it can't decode is dropped, with a warning in the
Log.

## What the Worker does

For each request, the Worker:

- Accepts only `POST`, and answers anything else with 405.
- Checks the `X-Hub-Signature-256` header against the webhook secret
  (`WEBHOOK_SECRET`). A bad or missing signature is a 401 and nothing is queued.
- Answers a `ping` with 204.
- Answers 400 to something that isn't a GitHub delivery, with no event name or
  delivery ID.
- Queues the event only when some trigger takes it. The triggers are the union
  of the automations' `github` triggers, given to the Worker as `EVENT_TRIGGERS`:
  a JSON list of `event` and, optionally, `actions`.

  ```json
  [{ "event": "push" }, { "event": "workflow_run", "actions": ["completed"] }]
  ```

  A trigger without `actions` takes every action of its event. An event with
  no action, such as a push, matches only a trigger without `actions`. A new
  automation widens the list with a deploy of the Worker.

- Answers 202, whether it queued the delivery or it wasn't an event Upkeep takes,
  and 500 if the queue didn't take it.

Duplicate deliveries are queued as they come: the server de-duplicates by
delivery ID.

### What it keeps of a delivery

Never the body. A queue message is capped at 128 KB and a push payload can be far
bigger, so the Worker keeps only the fields Upkeep reads:

| Field                         | Is                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------- |
| `delivery`, `event`, `action` | The delivery ID, the event name and its action                                   |
| `repo`                        | The repository, as `owner/name`                                                  |
| `sha`, `ref`                  | The commit and ref, from a push, a workflow run, a check suite or a pull request |
| `defaultBranch`               | Whether the branch is the repository's default branch                            |
| `number`                      | The pull request or issue number                                                 |
| `conclusion`, `workflow`      | A workflow run's or check suite's conclusion, and the workflow's name            |
| `url`                         | The page for what happened, such as a workflow run's                             |
| `package`, `version`          | For releases and package events: what was released                               |
| `actor`, `bot`                | Who sent it, and whether it was a bot                                            |
| `madeBy`                      | The run whose push this is an echo of. See below                                 |
| `dependencies`                | Whether a push changed a manifest, a lock file or the updater's config           |
| `receivedAt`                  | When the Worker got it                                                           |

The server keeps these rows for 30 days and prunes them daily.

### Own-push trailers

Every push Upkeep makes carries a trailer on its commit,
`Upkeep-Run: <run id>`, in the last paragraph of the message. When the Worker
slims a push, it reads that trailer from the push's head commit into `madeBy`.
The server never reads a commit message, only `madeBy`. The gate then refuses a
push whose `madeBy` names a run that pushed, as `own push`, so an automation
doesn't answer its own work. See [the gate](/automations#the-gate).

## Setting it up

1. Create the queue and turn on HTTP pull:

   ```bash
   cd packages/events
   bunx wrangler queues create upkeep-events
   bunx wrangler queues consumer http add upkeep-events
   ```

2. Create the GitHub App under your account. Its webhook URL is the Worker's,
   with a long random webhook secret, such as from `openssl rand -hex 32`. Give
   it read access to Contents, Actions, Pull requests and Checks, subscribe it
   to the events your `github` triggers name, and install it on your
   repositories.
3. Deploy the Worker with `WEBHOOK_SECRET` set to that secret and
   `EVENT_TRIGGERS` set to the triggers' JSON. The stack in
   `packages/events/alchemy.run.ts` holds the Worker and the queue, and the
   Deploy events workflow deploys it from `main` with both, the triggers
   written out in the workflow. See what a
   deploy would change with `mise run events:plan`, and deploy with
   `mise run events:deploy`. The Worker answers on the domain the stack names.
4. Create a Cloudflare API token limited to your account, with only Queues
   Write, then give the server `UPKEEP_EVENTS_QUEUE_ACCOUNT` (from
   `bunx wrangler whoami`), `UPKEEP_EVENTS_QUEUE_ID` (from
   `bunx wrangler queues info upkeep-events`) and `UPKEEP_EVENTS_QUEUE_TOKEN`.
   Set all three or none; the server pulls only when it has all three.

The App's **Advanced** page lists each delivery and its response: `202` when it
was queued or isn't an event Upkeep takes, `204` for the ping, and `401` when
the secret doesn't match.

## Running as the App

The same App can make the steps' own GitHub calls, so a day of roll-outs counts
against the App's rate limit rather than your account's, and their pushes show as
the App. The server holds the App's private key and hands each worker an
installation token. Give the server `UPKEEP_GITHUB_APP_ID` and
`UPKEEP_GITHUB_APP_PRIVATE_KEY`, and give the App write access to what its steps
change: Contents, Pull requests, Issues and Workflows. Add the App as a bypass
actor on any ruleset that stops direct pushes to the default branch.

What the App can't see, such as what's assigned to you, is read with your own
token, `UPKEEP_GITHUB_USER_TOKEN`. Without the App set up, steps use the
worker's own login.
