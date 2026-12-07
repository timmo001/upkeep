/**
 * Where this machine's Plannotator Inbox is published on the tailnet, as
 * `plannotator inbox status` says, so the dashboard can link to the threads
 * kept here. None when the Inbox isn't running or isn't published.
 */
import { Effect, Schema } from "effect";
import { run } from "./Command";

const Status = Schema.fromJsonString(
  Schema.Struct({
    tailnet_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

/** The Inbox's tailnet address, read now, or null. */
export const read = run("plannotator", ["inbox", "status", "--json"], {
  cwd: process.cwd(),
  trusted: "",
}).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Status)),
  Effect.map(({ tailnet_url }) => tailnet_url ?? null),
  Effect.orElseSucceed(() => null),
);
