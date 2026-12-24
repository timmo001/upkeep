import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { RequestId } from "@upkeep/api/ids";
import type { MessageStatus } from "@upkeep/api/requests/Schema";

// The spinner and dot are custom elements, so loading them needs a page; it's
// taken away again so the other tests run without one
GlobalRegistrator.register();

const { StatusAnnouncer } = await import("./message-status.ts");

await GlobalRegistrator.unregister();

const id = RequestId.make("req_01MAKW97SPKWV72Y2SE3N42R56");

const one = (kind: MessageStatus["kind"], text: string) => [
  { id, status: { kind, text } },
];

test("steps of work are held back; a change of kind is said at once", () => {
  const announcer = new StatusAnnouncer();

  const said = (at: number, kind: MessageStatus["kind"], text: string) =>
    announcer.hear(one(kind, text), at);

  expect(said(0, "working", "Thinking")).toBe("Thinking");
  expect(said(1000, "working", "Checking the house")).toBe(
    "Checking the house",
  );
  expect(said(3000, "working", "Thinking")).toBeUndefined();
  expect(said(4000, "working", "Thinking")).toBeUndefined();
  expect(said(5000, "problem", "Something went wrong")).toBe(
    "Something went wrong",
  );
  expect(announcer.hear([{ id }], 6000)).toBeUndefined();
});
