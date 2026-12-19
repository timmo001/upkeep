/**
 * The Inbox additions to the plugin: which `plannotator_inbox` calls start a
 * thread, the footer that says where the session is, and a review link's
 * public twin.
 */
import { expect, test } from "bun:test";
import { Option } from "effect";
import * as Inbox from "./inbox";
import * as Reviews from "./reviews";

const settings: Reviews.ReviewLinks = {
  domain: "review.example.com",
  ports: [19432, 19439],
  hosts: { "desktop.tailnet.ts.net": "desktop" },
};

test("only a send or a guide with a body and no reply_to starts a thread", () => {
  const started = (input: Record<string, string>) =>
    Option.exists(Inbox.decodeSendInput(input), Inbox.startsThread);

  expect(started({ action: "send_message", body: "Hello" })).toBe(true);
  expect(started({ action: "submit_guide", body: "Guide" })).toBe(true);
  expect(
    started({ action: "send_message", body: "Hello", reply_to: "msg_1" }),
  ).toBe(false);
  expect(started({ action: "send_message", body: "  " })).toBe(false);
  expect(started({ action: "read_thread" })).toBe(false);
  expect(
    started({ action: "send_message", body: "Hello", thread_id: "msg_1" }),
  ).toBe(false);

  // A thread name may be new, which the lookup below says
  expect(
    started({ action: "send_message", body: "Hello", thread: "Upkeep work" }),
  ).toBe(true);
});

const readThread = (folder: string) =>
  `call read_thread ${JSON.stringify({ project_path: folder })}`;

const projectOf = (id: string) =>
  JSON.stringify({ project: { id, name: id, root: "/x" }, threads: [] });

const threadsOf = (...names: Array<string | null>) =>
  JSON.stringify({ threads: names.map((name) => ({ name })) });

/** A `plannotator inbox` that answers from these listings, recording what it was asked. */
const inboxWith = (listings: Record<string, string>) => {
  const asked: Array<string> = [];

  const run: Inbox.Run = async (args) => {
    asked.push(args.join(" "));

    const found = listings[args.join(" ")];

    if (found === undefined) throw new Error("no Inbox");

    return found;
  };

  return { run, asked };
};

test("a named thread that is already in the project skips the footer, and a new name or a failed lookup keeps it", async () => {
  const { run, asked } = inboxWith({
    [readThread("/repo/a")]: projectOf("prj_a"),
    "threads list --project prj_a --all --json": threadsOf(
      "Upkeep work",
      null,
      "Other",
    ),
  });

  // Found in the project of the folder
  expect(await Inbox.namedThreadExists(run, "/repo/a", "Upkeep work")).toBe(
    true,
  );

  // A new name in that project, and a folder the Inbox can't place
  expect(await Inbox.namedThreadExists(run, "/repo/a", "Brand new")).toBe(
    false,
  );
  expect(await Inbox.namedThreadExists(run, "/repo/z", "Upkeep work")).toBe(
    false,
  );

  expect(asked).toContain("threads list --project prj_a --all --json");

  // The Inbox not answering: no thread is known, so the footer is added
  expect(
    await Inbox.namedThreadExists(inboxWith({}).run, "/repo/a", "Upkeep work"),
  ).toBe(false);
});

test("a project_path files the lookup under that folder, relative to the session's", () => {
  const input = (project_path?: string) =>
    Option.getOrThrow(
      Inbox.decodeSendInput({
        action: "send_message",
        body: "Hello",
        ...(project_path !== undefined && { project_path }),
      }),
    );

  expect(Inbox.projectFolder(input(), "/repo/a")).toBe("/repo/a");
  expect(Inbox.projectFolder(input("/repo/b"), "/repo/a")).toBe("/repo/b");
  expect(Inbox.projectFolder(input("../b"), "/repo/a")).toBe("/repo/b");
});

test("a loopback review link is given as this machine's tailnet link, on the review ports only", () => {
  const text =
    "Review: http://localhost:19432/r?x=1, http://127.0.0.1:19439/ and http://localhost:3000/ and https://desktop.tailnet.ts.net:19433/";

  expect(Reviews.mentionsLoopback(text)).toBe(true);
  expect(Reviews.mentionsLoopback("https://example.org/")).toBe(false);

  const given = Reviews.tailnetLinks(text, settings, "station.tailnet.ts.net");

  expect(given).toBe(
    "Review: https://station.tailnet.ts.net:19432/r?x=1, https://station.tailnet.ts.net:19439/ and http://localhost:3000/ and https://desktop.tailnet.ts.net:19433/",
  );

  // On a machine the options know, the rewritten link has its public twin
  expect(
    Reviews.missingTwins(
      Reviews.tailnetLinks(
        "http://localhost:19432/r",
        settings,
        "desktop.tailnet.ts.net",
      ),
      settings,
    ),
  ).toEqual(["https://desktop-19432.review.example.com/r"]);
});

test("the footer names the session, machine and folder", () => {
  expect(
    Inbox.footer({
      session: "ses_1",
      directory: "/repo",
      machine: "station",
    }),
  ).toBe("Session `ses_1` on station · `/repo`");
});

test("a tailnet review link gets its public twin, once, and other links none", () => {
  const text =
    "Review: https://desktop.tailnet.ts.net:19432/review?x=1 and https://example.org/ and https://desktop.tailnet.ts.net:8000/";

  expect(Reviews.missingTwins(text, settings)).toEqual([
    "https://desktop-19432.review.example.com/review?x=1",
  ]);

  expect(
    Reviews.missingTwins(
      `${text} https://desktop-19432.review.example.com/review?x=1`,
      settings,
    ),
  ).toEqual([]);

  expect(Reviews.publicLine(["https://a/", "https://b/"])).toBe(
    "Public: https://a/ · https://b/",
  );
});

test("review link options that don't decode leave links alone", () => {
  expect(
    Option.isNone(Reviews.fromOptions({ reviewLinks: { domain: "" } })),
  ).toBe(true);
  expect(Option.isNone(Reviews.fromOptions(undefined))).toBe(true);
  expect(Option.isSome(Reviews.fromOptions({ reviewLinks: settings }))).toBe(
    true,
  );
});
