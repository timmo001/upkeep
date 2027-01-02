/**
 * The agent tools manifest `upkeep ops --json` prints: the operations a
 * session may call, as `upkeep_<service>_<op>`, each with its input as JSON
 * Schema from the contract's own schema, plus the binary's version and
 * protocol so the plugin can refuse a binary it doesn't match. The plugin is
 * on another `effect` and imports nothing of Upkeep's, so this is all it
 * knows: it calls `upkeep <service> <op> --json -` for each tool, with the
 * input on standard input.
 */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-conditional-empty-object-spread -- the manifest walks JSON Schema documents, which are open dictionaries by nature */
import { protocol } from "@upkeep/api/protocol";
import { Schema } from "effect";
import { find, type Operation } from "../ops/table.ts";

/** The operations a session's `plugin` token may call, as the spec lists them. */
export const toolTags = [
  "coordinators.route",
  "coordinators.send",
  "coordinators.reply",
  "coordinators.accept",
  "coordinators.decline",
  "coordinators.markRead",
  "coordinators.messages",
  "coordinators.brief",
  "coordinators.freshSession",
  "coordinators.checkpoint",
  "coordinators.sleep",
  "coordinators.status",
  "work.get",
  "work.list",
  "work.create",
  "work.update",
  "work.advance",
  "work.link",
  "work.workOn",
  "work.release",
  "work.ownerOf",
  "held.hold",
  "held.answer",
  "held.escalate",
  "held.withdraw",
  "sessions.start",
  "sessions.list",
  "sessions.link",
  "sessions.ownerOf",
  "sessions.transcript",
  "sessions.wake",
  "sessions.end",
  "sessions.stopLeft",
  "live.snapshot",
  "live.explain",
  "log.read",
  "wiki.search",
  "wiki.page",
  "wiki.brief",
  "wiki.propose",
  "wiki.saveState",
  "checks.start",
  "checks.finish",
  "checks.fresh",
  "automations.list",
  "automations.tryIt",
  "runs.queue",
  "github.shepherdList",
  "github.shepherdAdd",
  "github.shepherdStop",
  "inbox.send",
  "inbox.withdraw",
  "requests.reply",
  "summary.add",
] as const;

/** Fields a tool always sends, whatever the agent says: a session answers as `session`, and its dismissal is never logged as the user's. */
export const fixed: Readonly<
  Record<string, Readonly<Record<string, unknown>>>
> = {
  "held.answer": { from: "session" },
  "held.withdraw": { by: "system" },
};

export const Tool = Schema.Struct({
  name: Schema.String,
  tag: Schema.String,
  service: Schema.String,
  op: Schema.String,
  description: Schema.String,
  /** The operation takes an optional `key`, which the CLI fills in so a retry is safe. */
  keyed: Schema.Boolean,
  /** The operation takes no input: the plugin sends none. */
  empty: Schema.Boolean,
  /** Fields the plugin sets itself over what the agent gave. */
  fixed: Schema.Record(Schema.String, Schema.Unknown),
  /** The input as JSON Schema (draft 2020-12), with its definitions under `$defs`. */
  input: Schema.Record(Schema.String, Schema.Unknown),
});

export type Tool = typeof Tool.Type;

export const Manifest = Schema.Struct({
  version: Schema.String,
  protocol: Schema.Int,
  tools: Schema.Array(Tool),
});

export type Manifest = typeof Manifest.Type;

export const toolName = (op: Pick<Operation, "service" | "op">) =>
  `upkeep_${op.service}_${op.op}`;

const notes: Readonly<Record<string, string>> = {
  "held.hold":
    "With pull it hands the user a pull request to approve, before you push anything: kind 'review', and Upkeep writes the title, summary and choices itself, reads the diff, commit and text from your folder and GitHub, and on Approve pushes that commit and opens it, or writes the edit, then tells you. To open one give repo, folder, base, branch, title, and body or bodyFile (commit everything first); to edit one give repo, number and what changes. Name the user's own checkboxes in boxes, left empty. Don't push or call gh.pr_create yourself, except for one with pictures or when Upkeep is down",
  "wiki.search":
    "text is what to look for, and is needed; limit is 10 unless set",
  "sessions.stopLeft":
    "Stops a command an ended agent left running. machine, group and invocation are the ones the message about it, or sessions.end, gives; reason is one line of why. Refused for a working agent's, and for a newer command under the same name. It gets 60 seconds to end before it's forced, and this answers once it's gone",
  "sessions.start":
    "When every capable machine is full, or at its limit of agents, it returns at once with a waiting session (queued: true, state: 'waiting') and starts it once there's room, as a new session that replaces it. sessions.end cancels it, and wakes follow through once it starts. machine is a wish: with no room there it starts on another machine on the coordinator's list, and hint says where it started and why. Add needs only when it can run nowhere else, for hardware, a service or a checkout on that machine: it waits 20 minutes at most, then starts there anyway. A worktree, or a folder no other machine has had a session in, counts as a checkout need. files takes full paths on this machine: the session gets them on whichever machine it starts on and is told where, so pass the brief and the like there rather than naming a machine because of them. A path that doesn't exist, a folder or an .env file is refused before anything starts",
  "wiki.propose":
    "heading names the ### entry text writes, and text leaves that heading line out: a decision needs it, and so does a fix unless text is the whole page below its title, sent with no section either. section, the ## section a new entry goes in, never stands in for heading. A new-page also takes indexLine, its line in index.md as one list item that names the page first, such as '- [[sources/hex]]: what it covers.'; landing adds it under the ## section of the page's first path segment in sorted place, so don't propose index.md. It is required when the wiki's check would refuse the page for not being listed there. said is { quote, where } when the user said or picked what text writes: it lands without asking, a decision as theirs. Without it a decision goes in as proposed by an agent, a change that would overturn or remove a decision of theirs (or any under automations/) waits for them, and marking a decision theirs is refused",
  "requests.reply":
    "The result's announced says whether the speakers took it: 'away', 'night', 'no-person' and 'no-speaker' are expected, not failures. For a request spoken to a speaker, 'announced' means that speaker says it, whether it was still waiting or had it announced later",
  "runs.queue": 'fired.by must be "session" for a session',
  "work.update":
    "patch.status is a line shown under the work, { text, next?, until? } of up to 160 characters each: write it when the work waits on something Upkeep can't see, or is parked with nobody on it. null clears it. patch.place moves your coordinator's todo work in the queue: { to: 'top' }, { before: <work id> } or { after: <work id> }",
  "held.answer":
    "Answers an item. On a permission or a wiki change the answer is your own, shown as 'Answered by the agent <this session>', never as the user's. A permission takes allow-once or deny only, from the coordinator that has it: allow-once when what it asks for is correct and safe, else deny, saying in text what to do instead. Deny rather than ask the user. Send note { verdict: none | fix-rule | use-tool | new-allow, rule?, why } too: whether a lasting rule makes sense (no, fix a rule that misreads a harmless command, point the command at a tool, or let agents do something new), the rule it would be, and one line on why. You can't allow what could bring Home Assistant down, reboot or power off a machine, or post in the user's name (a comment, reply, review or pull request): deny it, or pass it on with held.escalate when the user asked for that very thing. On anything else it records an answer the user gave you in chat, shown as 'Answered in chat, recorded by <this session>'",
  "held.escalate":
    "Passes a permission your coordinator has on to the user, saying why in reason. Only for what no coordinator can allow (it could bring Home Assistant down, reboot or power off a machine, or post in the user's name), and only when the user asked for that very thing. Any other is refused: deny it instead",
  "held.withdraw":
    "Pulls back an open item of your own coordinator, never answers it: say why in reason, which Decisions, the Log and the Inbox show as 'Pulled back by <coordinator>: <reason>'. Only a coordinator's session pulls back an item with choices, and no agent ever pulls back a permission (answer it, or pass it on with held.escalate); an asks-you item then stays settled until GitHub shows new activity on it. An item already answered or closed is refused (AlreadyAnswered with the answer that stood, or HeldClosed), never pulled back",
};

/** The fields of an input schema, required ones starred, since the contract carries no descriptions. */
const fieldsOf = (input: Tool["input"]) => {
  const properties = input.properties;
  const required = Array.isArray(input.required) ? input.required : [];

  return typeof properties === "object" && properties !== null
    ? Object.keys(properties).map((name) =>
        required.includes(name) ? `${name}*` : name,
      )
    : [];
};

const describe = (op: Operation, input: Tool["input"]) => {
  const fields = fieldsOf(input);

  return [
    op.description,
    ...(fields.length === 0
      ? []
      : [`Input: ${fields.join(", ")} (* required)`]),
    ...Object.entries(fixed[op.tag] ?? {}).map(
      ([key, value]) => `${key} is always ${JSON.stringify(value)}`,
    ),
    ...(notes[op.tag] === undefined ? [] : [notes[op.tag]]),
  ].join(". ");
};

/** A union of objects as one object with every field, for a provider that wants an object at the root; the binary still decodes the real schema. */
const flatten = (schema: Tool["input"]): Tool["input"] => {
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : undefined;

  if (branches === undefined || schema.type === "object") return schema;

  const objects = branches.filter(
    (branch): branch is Record<string, unknown> =>
      typeof branch === "object" && branch !== null && branch.type === "object",
  );

  if (objects.length !== branches.length)
    return { type: "object", properties: {} };

  const properties = Object.assign(
    {},
    ...[...objects]
      .reverse()
      .map((branch) =>
        typeof branch.properties === "object" ? branch.properties : {},
      ),
  );

  const first = objects[0]?.required;
  const required: ReadonlyArray<unknown> = Array.isArray(first) ? first : [];

  return {
    type: "object",
    properties,
    required: required.filter((name) =>
      objects.every(
        (branch) =>
          Array.isArray(branch.required) && branch.required.includes(name),
      ),
    ),
    additionalProperties: true,
  };
};

const inputOf = (op: Operation): Tool["input"] => {
  // A tool takes an object; one with no payload takes an empty one
  if (op.empty) return { type: "object", properties: {} };

  const document = Schema.toJsonSchemaDocument(op.payload);

  return {
    ...flatten(document.schema),
    ...(Object.keys(document.definitions).length === 0
      ? {}
      : { $defs: document.definitions }),
  };
};

export const toolOf = (op: Operation): Tool => {
  const input = inputOf(op);

  return {
    name: toolName(op),
    tag: op.tag,
    service: op.service,
    op: op.op,
    description: describe(op, input),
    keyed: op.keyed,
    empty: op.empty,
    fixed: fixed[op.tag] ?? {},
    input,
  };
};

/** The tools whose tags the ops table holds; a tag it lacks is the test's to catch. */
export const tools: ReadonlyArray<Tool> = toolTags.flatMap((tag) => {
  const op = find(tag);

  return op === undefined ? [] : [toolOf(op)];
});

export const manifest = (version: string): Manifest => ({
  version,
  protocol,
  tools,
});
