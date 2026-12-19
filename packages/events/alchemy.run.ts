/**
 * The events Worker's infrastructure as an Alchemy stack: the `upkeep-events`
 * Worker at events.upkeep.timmo.dev, producing to the `upkeep-events` Queue
 * the server pulls from. The GitHub App's webhook secret goes in
 * WEBHOOK_SECRET, and the union of the automations' `GitHub` triggers in
 * EVENT_TRIGGERS (JSON, see src/triggers.ts), which sets what's queued.
 *
 * Until the switch the live Worker stays on main's build: run
 * `mise run events:plan` from the rebuild branch to see the change, and never
 * `events:deploy`.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "upkeep-events",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Both were made by hand with Wrangler before this stack, so they're
    // adopted rather than failing as someone else's. The queue's HTTP pull
    // consumer stays as it was set up, outside the stack
    const queue = yield* Cloudflare.Queues.Queue("Queue", {
      name: "upkeep-events",
    }).pipe(Alchemy.AdoptPolicy.adopt(true));

    const events = yield* Cloudflare.Worker("Worker", {
      name: "upkeep-events",
      main: "src/index.ts",
      domain: "events.upkeep.timmo.dev",
      workersDev: false,
      compatibility: { date: "2026-10-01" },
      env: {
        EVENTS: queue,
        WEBHOOK_SECRET: Config.Redacted("WEBHOOK_SECRET"),
        EVENT_TRIGGERS: Config.String("EVENT_TRIGGERS"),
      },
    }).pipe(Alchemy.AdoptPolicy.adopt(true));

    return { url: events.url };
  }),
);
