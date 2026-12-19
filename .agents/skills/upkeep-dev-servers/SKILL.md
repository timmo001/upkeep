---
name: upkeep-dev-servers
description: Run, check and stop Upkeep's CLI, server and docs dev processes through the serve:* mise tasks and Pitchfork. Use before starting any Upkeep dev process, for a one-off run of the built binary, or when a *.upkeep.localhost address doesn't resolve.
license: Apache-2.0
compatibility: Needs mise and Pitchfork from the upkeep repository root.
---

# Upkeep dev servers

Start dev processes with the `serve:*` tasks, never in the foreground. Each has
`status`, `logs`, `restart` and `stop` tasks beside it, such as
`serve:server:status`.

| Task           | Runs                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `serve:cli`    | The CLI in watch mode. Don't run `mise run dev`: it never exits.                                                  |
| `serve:docs`   | The docs site at `https://docs.upkeep.localhost`. Don't run `mise run docs:dev`.                                  |
| `serve:server` | The server in watch mode at `https://server.upkeep.localhost`, over a throwaway store and wiki in `.dev/`.        |

For a one-off run, `mise run build` and run `./dist/upkeep`.

## The dev server

`serve:server` runs `upkeep serve` with `UPKEEP_STATE_DIR` and `UPKEEP_WIKI_DIR`
set to `.dev/state` and `.dev/wiki` (from `pitchfork.toml`), on the daemon's
port, and checks `GET /api/health`. It holds no tokens until you make one, on
the same store:

```bash
UPKEEP_STATE_DIR=.dev/state bun packages/cli/src/index.ts token issue --scope cli --name dev
```

Point the CLI at it with `UPKEEP_SERVER=https://server.upkeep.localhost` and
`UPKEEP_TOKEN=<the secret>`. `upkeep selftest` needs no server: it boots its own
on a temporary folder.

## Addresses

Servers get a daemon with a port, reached at `https://<daemon>.upkeep.localhost`
through the Pitchfork proxy. Never add the proxy's own port, such as `:8443`:
run `pitchfork proxy doctor`, then `pitchfork proxy setup`, to restore the 443
redirect instead.

## Tests that start processes

`mise run test:tear:system <suite>` and `mise run test:tear:dashboard <Area>`
start their own server and workers, and are not `serve:*` daemons. They're long:
run them in the foreground with a long timeout, one at a time.
