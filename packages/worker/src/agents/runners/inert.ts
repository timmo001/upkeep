/**
 * OpenCode puts a command's text into its template and then runs every !`...`
 * in the result. The template takes the whole text as `$ARGUMENTS`, or pieces
 * of it split on spaces and quotes as `$1`, `$2`, joined in any order. So a `!`
 * that may end a piece, and a lone backtick that may start one (it would meet a
 * template's own `!`), get a zero-width space, which splits nothing. Two or
 * more backticks start no shell line, so fences are left whole.
 */
export const inert = (text: string) =>
  text
    .replace(/!(?=[\s"'`]|$)/g, "!\u200B")
    .replace(/(?<=^|[\s"']|\[Image\s+\d+\])`(?!`)/gi, "\u200B`");
