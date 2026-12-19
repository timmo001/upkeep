/**
 * The `plannotator` the `agents` suite puts on a worker's `PATH`: it takes
 * `inbox call <action> <json>` as the real one does and forwards it to the
 * suite's stand-in Inbox at the URL it's given, then answers as the real
 * one does: the result on stdout with exit 0, or `<code>: <message>` on
 * stderr with exit 1. Its process is new each call, so the Inbox's state
 * lives in the suite, which answers one call at a time.
 *
 * Arguments: the stand-in's URL, then the door's own arguments.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- a one-shot script the door runs as a process, answering on its own stdout */
import { Schema } from "effect";

const Answer = Schema.Struct({
  exit: Schema.Int,
  out: Schema.String,
  err: Schema.String,
});

const decodeAnswer = Schema.decodeUnknownSync(Answer);

const [url = "", group = "", verb = "", action = "", json = "{}"] =
  process.argv.slice(2);

if (group !== "inbox" || verb !== "call") {
  process.stderr.write(`usage: plannotator inbox call <action> <json>\n`);
  process.exit(2);
}

const response = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ action, input: JSON.parse(json) }),
});

const answer = decodeAnswer(await response.json());

process.stdout.write(answer.out);

process.stderr.write(answer.err);

process.exit(answer.exit);
