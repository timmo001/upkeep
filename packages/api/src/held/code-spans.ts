/**
 * Markdown's code spans as CommonMark reads them, a pure module: a run of
 * backticks closes at the next run of exactly as many, and a run with no such
 * partner is only backticks. Neither end may give a backtick back, as a
 * looser match finds spans no renderer draws, and what follows gets out.
 */
export const codeSpans = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
