import { expect, test } from "bun:test";
import { plainWords } from "./speech.ts";

const file = (mime: string) => ({ id: "file_a", name: "a", mime, bytes: 1 });

test("a reply's plain words drop what can't be said", () => {
  const said = [
    "Edinburgh.",
    "# Tides\nThe *Moon* pulls the __sea__.",
    "- Mercury\n- [x] Venus!\n2. Earth",
    "> Run `ls` in my_folder",
    "~~No~~ yes, it's 5 * 3 = 15.",
    "Read [the docs](https://x.io) or https://y.io/a_(b). Now <https://z.io>",
    "Here:\n```py\nprint(1)\n```\nDone.",
    "Sizes:\n| a | b |\n|---|---|\n\n---\nThat's all.",
    "Times:\nDay | Bin\n--- | ---\nMonday | Green\nDone.",
    "Short answer.\n**[Full answer]**\nLong answer.",
    ":::success Back on\nThe plug responds.\n:::",
    "Done.\n<details><summary>Earlier</summary>\n\n- 9pm\n</details>\n:::details More\nHidden\n:::\nBye.",
    "Table only:\n| a |\n|---|",
    "| a |\n|---|",
    "Done. <details><summary>More</summary>Secret</details> All clear.",
    "<details>a<details>b</details>Still folded</details>Kept.",
    "Fixed [item[0]](https://x.io) and [the [old] one][ref].",
    "See ![Item [1]](a.png) and ![Door](door.png) now.",
    "**a **bold** word and __another__",
    "Done. <details>a</details> <details>\nhidden\n</details> After.",
  ].map((text) => plainWords({ text }));

  expect(said).toEqual([
    "Edinburgh.",
    "Tides.\nThe Moon pulls the sea.",
    "Mercury.\nVenus!\nEarth.",
    "Run ls in my_folder",
    "No yes, it's 5 * 3 = 15.",
    "Read the docs or the link. Now the link",
    "Here:\nDone.",
    "Sizes:\nThat's all.",
    "Times:\nDone.",
    "Short answer.",
    "Back on.\nThe plug responds.",
    "Done.\nBye.",
    "Table only:",
    "I've sent the answer to your chat.",
    "Done. All clear.",
    "Kept.",
    "Fixed item[0] and the [old] one.",
    "See Item [1] and Door now.",
    "**a bold word and another",
    "Done.\nAfter.",
  ]);

  expect([
    plainWords({ text: "", files: [file("image/png")] }),
    plainWords({ text: "![Front door](door.mp4)" }),
    plainWords({
      text: "",
      files: [file("image/png"), file("image/jpeg"), file("video/mp4")],
    }),
    plainWords({ text: "| a |", spoken: "**Bins** go [today](https://x.io)." }),
  ]).toEqual([
    "I've sent a picture.",
    "I've sent a video.",
    "I've sent pictures and a video.",
    "Bins go today.",
  ]);
});
