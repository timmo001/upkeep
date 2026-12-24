import { expect, test } from "bun:test";
import { scanPack } from "./scan.ts";

const encode = (text: string) => new TextEncoder().encode(text);

/** What the scan says of `text` given `size` bytes at a time. */
const scanned = (text: string, size = 3) => {
  const scan = scanPack();
  const bytes = encode(text);

  for (let at = 0; at < bytes.length; at += size)
    scan.push(bytes.subarray(at, at + size));

  return scan.result();
};

const pack = JSON.stringify({
  sessions: [
    {
      id: "ses_one",
      parent: null,
      title: 'Says "id": "ses_no" \\ {[',
      running: true,
      transcript: { info: { id: "ses_no" }, messages: [1.5, -2e3, {}, []] },
    },
    { id: "ses_two", parent: "ses_one" },
  ],
  folders: [{ id: "ses_no" }],
});

test("a whole pack gives its sessions' ids, however it arrives", () => {
  for (const size of [1, 2, 7, 1000])
    expect(scanned(pack, size)).toEqual(["ses_one", "ses_two"]);
});

test("what isn't one whole pack gives nothing", () => {
  const broken = [
    "",
    pack.slice(0, -1),
    `${pack}{}`,
    `${pack} x`,
    "[]",
    "the copy of ses_one",
    '{"sessions":[{"id":"ses_one"}]}',
    '{"folders":[]}',
    '{"sessions":[{"id":"ses_one"},],"folders":[]}',
    '{"sessions":[{"id":"ses_one"}] "folders":[]}',
    '{"sessions":[{"id":ses_one}],"folders":[]}',
  ];

  for (const text of broken) expect(scanned(text)).toBeUndefined();
});
