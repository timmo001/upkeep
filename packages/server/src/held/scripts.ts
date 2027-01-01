/**
 * Answers for the rest of a script: one tool, in one `execute` call of one
 * session. Kept in memory only, so a restart asks again.
 */
import { coversScript, whyTheirs } from "@upkeep/api/held/kinds";
import { isNamed } from "@upkeep/api/held/permission-format";
import {
  scriptStandingOf,
  type Answer,
  type RecordedPermission,
} from "@upkeep/api/held/Schema";
import { DateTime, Duration, Struct } from "effect";

/** However its script ends, or if it never does. */
const lasts = Duration.days(1);

/**
 * Whether one answer may cover a request and its script's later calls to the
 * tool, judged from the whole request.
 */
export const offersScript = (input: RecordedPermission) =>
  input.scriptTool !== undefined &&
  input.call !== undefined &&
  input.input !== undefined &&
  input.parent === undefined &&
  isNamed(input.action, input.scriptTool) &&
  whyTheirs(input) === undefined &&
  coversScript(Struct.assign(input, { tool: input.scriptTool }));

interface Given {
  readonly session: string;
  readonly held: string;
  readonly from: Answer["from"];
  readonly until: DateTime.Utc;
}

const keyOf = (record: RecordedPermission) =>
  record.call === undefined || record.scriptTool === undefined
    ? undefined
    : JSON.stringify([record.session, record.call, record.scriptTool]);

export const make = () => {
  const given = new Map<string, Given>();

  return {
    allow: (
      record: RecordedPermission,
      held: string,
      from: Answer["from"],
      at: DateTime.Utc,
    ) => {
      const key = keyOf(record);

      for (const [each, answer] of given)
        if (DateTime.isGreaterThanOrEqualTo(at, answer.until))
          given.delete(each);

      if (key !== undefined)
        given.set(key, {
          session: record.session,
          held,
          from,
          until: DateTime.addDuration(at, lasts),
        });
    },

    /** The answer covering a request whose record or facts name its script's tool. */
    covering: (record: RecordedPermission, now: DateTime.Utc) => {
      const key = keyOf(record);
      const found = key === undefined ? undefined : given.get(key);

      return found === undefined ||
        DateTime.isGreaterThanOrEqualTo(now, found.until)
        ? undefined
        : { standing: scriptStandingOf(found.held), from: found.from };
    },

    forget: (session: string) => {
      for (const [key, answer] of given)
        if (answer.session === session) given.delete(key);
    },
  };
};
