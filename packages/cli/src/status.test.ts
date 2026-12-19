/**
 * The status JSON the Omarchy bar widget reads (`upkeep status --json`):
 * `health`, `summary`, `needs` (each with `kind`, `title`, `path` and a
 * numeric `at`), `workers` and `bar.text`, as the widget's service and panel
 * use them. The widget is in the dotfiles, so this pins what it depends on.
 */
import { MachineId } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { DateTime, Schema } from "effect";
import { build, json } from "./status.ts";

const widget = Schema.Struct({
  health: Schema.Literals(["ok", "warning", "degraded"]),
  summary: Schema.String,
  needs: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      title: Schema.String,
      path: Schema.String,
      at: Schema.Finite,
    }),
  ),
  workers: Schema.Array(Schema.String),
  bar: Schema.Struct({ text: Schema.String }),
});

/** What the widget does: `JSON.parse` of the command's output. */
const asRead = (status: ReturnType<typeof json>) =>
  Schema.decodeUnknownSync(widget)(JSON.parse(JSON.stringify(status)));

const held = (title: string, at: number) => ({
  title,
  createdAt: DateTime.makeUnsafe(at),
});

test("the status the widget reads: needs newest first, workers by connection, the bar's count", () => {
  const read = asRead(
    json(
      build({
        held: [held("Older", 1_000), held("Newer", 2_000)],
        live: [],
        machines: [
          { id: MachineId.make("desktop"), connected: true },
          { id: MachineId.make("laptop"), connected: false },
        ],
        work: [{ state: "todo" }, { state: "review" }],
        at: 3_000,
      }),
    ),
  );

  expect(read.health).toBe("warning");
  expect(read.summary).toBe("2 things need you; 2 open work items");
  expect(read.needs.map((item) => item.title)).toEqual(["Newer", "Older"]);
  expect(read.needs.map((item) => item.at)).toEqual([2_000, 1_000]);
  expect(read.needs.every((item) => item.kind === "needs")).toBe(true);
  expect(read.workers).toEqual(["desktop"]);
  expect(read.bar.text).toBe("\uf0ad 2");
});

test("nothing waiting and no worker connected is degraded, and the bar says so", () => {
  const read = asRead(
    json(build({ held: [], live: [], machines: [], work: [], at: 0 })),
  );

  expect(read.health).toBe("degraded");
  expect(read.summary).toBe("Nothing needs you; no worker live");
  expect(read.needs).toEqual([]);
  expect(read.bar.text).toBe("\uf0ad !");
});
