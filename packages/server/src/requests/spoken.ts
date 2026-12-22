const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What the speakers say for a reply: the person's name first, so the room
 * knows who it's for, unless the reply already opens with it ("Paul, ...",
 * "Hi Paul, ..."), which would have them hear it twice.
 */
export const spoken = (name: string, text: string) => {
  const who = name.replace(/\s+/g, " ").trim();

  if (who === "") return text;

  // The name among the reply's first few words
  const opens = new RegExp(
    `^\\P{L}*(?:\\p{L}+\\P{L}+){0,3}?${escaped(who)}(?!\\p{L})`,
    "iu",
  );

  return opens.test(text.trimStart()) ? text : `${who}, ${text}`;
};
