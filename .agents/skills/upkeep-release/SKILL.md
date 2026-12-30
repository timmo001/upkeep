---
name: upkeep-release
description: Roll an Upkeep change out to the server, dashboard and workers, and release its binaries. Use after pushing a change to main that the server, dashboard or workers need, when a change raises `protocol` in packages/api/src/protocol.ts, to check or force a worker's update, to publish a release, to debug the Publish Arch git package or Release workflows, or to roll back within the 14 days after the switch.
license: Apache-2.0
compatibility: Needs mise, Bun and the gh Code Mode tools, and the upkeep CLI paired with the server, from the upkeep repository root.
---

# Rolling out and releasing Upkeep

The server and dashboard run from the `upkeep-git` Arch package under a service
on the always-on machine, which also runs a worker (the private machine notes
name it). Workers run from `upkeep-git` too, or from a release's
`upkeep-linux-x64` and `upkeep-linux-arm64` binaries through mise on machines
without it.

So a push to `main` is what updates the server, the dashboard and the
`upkeep-git` workers, with no release. A release only matters for
mise-installed workers.

## Prove it on a branch build first

CI is a check that runs after a push, not how a change gets proved. On Station,
which runs the server and a worker from `upkeep-git`, a builder puts its own
tested build live before pushing:

1. `mise run check` passes, and the change is committed (rebased onto what
   you'll push, so the commit's SHA is the one the package is built from).
2. `mise run live:swap` from your worktree (`--check` runs and records the
   check). It refuses on a dirty tree, a check that hasn't passed for exactly
   that tree, runs mid-step (`upkeep live snapshot`, checked again under the
   swap lock after the build), or a `protocol` change or a server that isn't
   answering (`--allow-protocol` accepts it and says which workers get
   refused). Then it builds, copies the binary to
   `~/.local/lib/upkeep/<version>/`, points the server and worker units at it
   with a systemd drop-in, restarts the server, brings the worker up on it and
   waits for `/api/health` and the worker to report the new version. Pacman's
   files aren't touched, and a swap that doesn't come up rolls itself back. It
   also fast-forwards the live checkout OpenCode loads the plugin from (only if
   clean, on `main` and the commit is on `origin/main`, so a branch build
   leaves it where it is) and rebuilds the plugin part;
   sessions pick it up on their next reload or service restart, which is
   Machines' call, not the swap's. Every first-party run does the same for the
   installed package's commit, so the plugin can't fall behind it.
3. Look at it running (`mise run live:status`, the dashboard, the log), and
   `mise run live:rollback` (`--package` for `/usr/bin/upkeep`) if it's wrong.
4. Push the same commit. When the package that push builds is installed, the
   `first-party` stage removes the drop-ins, restarts the units onto the
   package and logs it, if the package contains the swapped commit. A package
   older than the swap leaves the swap in place. `upkeep status` names a
   machine running a swapped build, and its commit.

Other machines keep the packaged path below, and the checks after the push
(CI, the publish run, `first-party`) still run as a check.

## After a push to main

`publish-arch-git.yml` builds `upkeep-git` on each push to `main` that changes a
package's source or manifest, the lockfile or the packaging, and dispatches it to
the package repository, whose own publish run puts it in the package repository.
That run succeeding is what fires each machine's `first-party` automation
(`machine-<machine>-first-party`): it runs the machine's `first-party` stage,
which upgrades the package, and the package's
install script restarts the server service and drains the worker onto the new
binary. The automation runs at any hour and coalesces while a run waits, and a
daily run is the safety net. The worker finishes its run, this one among them,
before it restarts, so the run ends `succeeded`.

Check it landed for every change the server or dashboard serves:

1. Watch the Publish Arch git package run for the pushed commit in a background
   shell with `gh run watch <id> --exit-status`. Once it has dispatched, watch
   the newest publish run in the package repository the same way.
2. Read that machine's `first-party` runs from the Log, with
   `upkeep log read --json '{"coordinator":"machines","limit":20}'`, since a
   finished run is a log row. The server machine's latest run should say it
   upgraded `upkeep-git` to a version with the pushed commit's short SHA, or a
   later one, in it.
3. If it hasn't run since the build, or failed, queue it by hand with
   `upkeep runs queue --json '{"automation":"<id>","fired":{"_tag":"ByHand","by":"cli"}}'`,
   which goes through the gate (a worker token, such as a builder's shell on
   that machine has, may queue only its own machine's `first-party` this way),
   then read the log again.
4. `curl` the server's `/api/health`, and read Now in the dashboard: the server
   should be healthy with its workers live.

Workers lose the server for a few seconds while it restarts and reconnect, so a
refused connection in a worker's log then is expected.

## When `protocol` rises

Raise `protocol` in `packages/api/src/protocol.ts` with any change to an RPC
group's shape. The server refuses a worker on another protocol, and a
mise-installed worker's `upkeep self-update` finds nothing newer until a release,
so it takes no runs at all. So a change that raises `protocol` is released in the
same rollout. Releases are part of this repository's rollout, one that makes
people change their setup included: its notes say what to change. Nothing tells
such a worker that a release is out, so run `upkeep self-update` on its machine
afterwards, then restart its worker.

1. Run `mise run check`, commit and push the change.
2. Write the notes with the `groundwork-release-notes` skill, from
   `git log <last tag>..HEAD`. For Upkeep:
   - A raised `protocol` always goes under `### Breaking`: the server refuses
     workers on the old one and the OpenCode plugin refuses a binary on
     another, so say that mise-installed workers need `upkeep self-update`,
     `upkeep-git` ones the new package, and running OpenCode sessions a reload
     once the plugin updates.
   - A renamed or removed CLI command or flag, setting, automation field or
     plugin variable goes there too, with how to move to its replacement.
   - In `### Other changes`, group what the sections above don't already
     explain by part: `**Dashboard**:`, `**Server**:`, `**Worker**:`,
     `**Automations**:`, `**CLI**:`, `**OpenCode plugin**:` and
     `**Android**:`. Leave out a part with nothing left to say.
   - Link new features to their page on
     [upkeep.timmo.dev](https://upkeep.timmo.dev).
3. Create the release with `gh.release_create`, tag and title the bare version
   (such as `1.2.0`, with no `v`), `target` the release commit's full SHA.
4. Watch the Release run in a background shell with
   `gh run watch <id> --exit-status`. It builds the binary for each
   architecture at that tag, checks `upkeep --version` prints `upkeep v<version>`,
   and attaches `upkeep-linux-x64`, `upkeep-linux-arm64` and `SHA256SUMS`. Check
   `gh.release_view` lists all three. The Home Assistant client and
   integration jobs can fail without affecting the workers' binaries. A release
   which leaves the Android app alone has no APK: the Android workflow adds
   `upkeep-<version>.apk` only when the app changed since the last one
   published.
5. Run `upkeep self-update` on each mise-installed worker, or let its service
   do it, and check the worker connects.

## The 14 days after the switch

For 14 days after the switch the old store, its backups and the old worker
caches stay as the rollback point, and `packages/migrate` stays for the import.
Fix forward: a bad change is fixed and pushed like any other.

A rollback is only for a failure that can't be fixed forward, and is the switch
runbook's own, in this order:

1. Revert the merge on `main` and push. A downgrade of the package alone would
   be reinstalled by `first-party`.
2. Redeploy the events Worker and the docs at the reverted commit.
3. Pin the mise-installed workers to the previous release.
4. Swap the old store back in for the new one.
5. Check out `main` in the live plugin checkout and restart OpenCode.
6. Reset the wiki to its pre-switch point.

It costs whatever the new system recorded after the switch. Pushes and comments
it made on GitHub stay. On day 14 the old store, its backups, the old caches and
`packages/migrate` are deleted, after your say, since that can't be undone.
